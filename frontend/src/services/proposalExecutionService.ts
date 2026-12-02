import {
  LocalProposal,
  ProposalRepository,
  ReminderRepository,
  ProposedActionItem,
} from '../db';
import { LocalNotificationScheduler, localNotificationScheduler } from './localScheduler';
import { CloudCommitClient } from './cloudCommitClient';
import { AppConfigStore, CONFIG_KEYS, SecureCredentialStore, STORAGE_KEYS } from '../config/storage';
import { notificationService } from './notifications';
import { CalendarService, calendarService } from './calendarService';

// Ensure prototype methods exist for standard clients
if (typeof (CloudCommitClient.prototype as any).commitPlan !== 'function') {
  (CloudCommitClient.prototype as any).commitPlan = async function (
    proposal: LocalProposal,
    expectedVersion: number,
    pushToken?: string | null
  ) {
    let prop = proposal;
    if (pushToken && prop.proposed_actions) {
      try {
        const actions = JSON.parse(prop.proposed_actions);
        let modified = false;
        for (const a of actions) {
          if (!a.recipient) {
            a.recipient = pushToken;
            modified = true;
          }
        }
        if (modified) {
          prop = { ...prop, proposed_actions: JSON.stringify(actions) };
        }
      } catch {
        // ignore JSON parse issue
      }
    }
    return await this.commitProposal(prop, expectedVersion);
  };
}

if (typeof (LocalNotificationScheduler.prototype as any).schedule !== 'function') {
  (LocalNotificationScheduler.prototype as any).schedule = function (reminderId: string) {
    return this.scheduleReminder(reminderId);
  };
}

export const cloudCommitClient = new CloudCommitClient();
export const localScheduler = localNotificationScheduler;

export interface ProposalExecutionOptions {
  exportToCalendar?: boolean;
}

export interface ProposalExecutionResult {
  success: boolean;
  proposal: LocalProposal;
  message: string;
  error?: string;
  isPartialFailure?: boolean;
}

export interface ProposalRecoverySummary {
  recoveredCount: number;
  repairedCount: number;
  failedCount: number;
  details: Array<{
    proposalId: string;
    outcome: 'repaired_to_executed' | 'scheduled_to_executed' | 'marked_failed' | 'marked_partial_failure';
    reason: string;
  }>;
}

export class ProposalExecutionService {
  private executingLocks: Set<string> = new Set();

  constructor(
    private proposalRepo: ProposalRepository = new ProposalRepository(),
    private reminderRepo: ReminderRepository = new ReminderRepository(),
    private scheduler: LocalNotificationScheduler = localNotificationScheduler,
    private cloudClient: CloudCommitClient = new CloudCommitClient(),
    private calendarSvc: Pick<CalendarService, 'exportSession'> = calendarService
  ) {}

  /**
   * Approves and executes a pending proposal.
   *
   * SECURITY & GATING INVARIANTS:
   * 1. Proposal must exist and be in 'pending_approval' status.
   * 2. Version must match expectedVersion exactly.
   * 3. Concurrent duplicate execution of the same proposal is blocked via mutex lock.
   * 4. Rejected, invalidated, or executed proposals are strictly forbidden from executing.
   * 5. If delivery_method is 'cloud', attempts cloud commit via cloudCommitClient.commitPlan().
   *    If offline or cloud fails, triggers graceful local fallback via localScheduler.schedule()
   *    and marks the proposal executed_with_local_fallback.
   * 6. If delivery_method is 'local', persists in SQLite and schedules OS notification.
   *    Handles partial failure truthfully if scheduling fails after persistence.
   */
  async approveAndExecute(
    proposalId: string,
    expectedVersion: number,
    clientOverride?: CloudCommitClient,
    options?: ProposalExecutionOptions
  ): Promise<ProposalExecutionResult> {
    // 1. Concurrency lock
    if (this.executingLocks.has(proposalId)) {
      throw new Error(
        `Proposal '${proposalId}' is already currently executing. Duplicate execution prevented.`
      );
    }

    this.executingLocks.add(proposalId);

    try {
      // 2. Fetch and verify proposal
      const proposal = await this.proposalRepo.getById(proposalId);
      if (!proposal) {
        throw new Error(`Proposal '${proposalId}' not found.`);
      }

      if (proposal.version !== expectedVersion) {
        throw new Error(
          `Version conflict: Proposal is at revision ${proposal.version}, but approval was requested for revision ${expectedVersion}. Please review and approve the latest revision.`
        );
      }

      if (proposal.status !== 'pending_approval') {
        throw new Error(
          `Cannot approve proposal in state '${proposal.status}'. Only 'pending_approval' proposals can be approved.`
        );
      }

      // 3. Explicit Approval Transition
      const now = new Date().toISOString();
      const approvedProposal = await this.proposalRepo.transitionStatus(
        proposalId,
        'pending_approval',
        'approved',
        expectedVersion,
        { approval_timestamp: now }
      );

      // Transition approved -> executing
      const executingProposal = await this.proposalRepo.transitionStatus(
        proposalId,
        'approved',
        'executing',
        expectedVersion,
        { execution_status: 'pending' }
      );

      // 4. Cloud Delivery Path (Phase 4.6 with Graceful Local Fallback)
      if (approvedProposal.delivery_method === 'cloud') {
        // Grab push token
        let pushToken: string | null = null;
        try {
          const storedToken = await SecureCredentialStore.getItem(STORAGE_KEYS.RECIPIENT_PUSH_TOKEN);
          if (storedToken?.success && storedToken.value) {
            pushToken = storedToken.value;
          }
          if (!pushToken) {
            const notifStatus = notificationService.getStatus();
            if (notifStatus?.token) {
              pushToken = notifStatus.token;
            }
          }
        } catch {
          // Non-fatal credential read error
        }

        // Attach pushToken to actions if missing
        let proposalToCommit = executingProposal;
        if (pushToken) {
          try {
            const actions: ProposedActionItem[] = JSON.parse(executingProposal.proposed_actions);
            let modified = false;
            for (const action of actions) {
              if (!action.recipient) {
                action.recipient = pushToken;
                modified = true;
              }
            }
            if (modified) {
              proposalToCommit = {
                ...executingProposal,
                proposed_actions: JSON.stringify(actions),
              };
            }
          } catch {
            // Ignore JSON parse errors
          }
        }

        const client = clientOverride ?? this.cloudClient;
        let commitResult: any = null;
        let cloudSuccess = false;
        let cloudError: string | null = null;

        try {
          if (typeof (client as any).commitPlan === 'function') {
            commitResult = await (client as any).commitPlan(proposalToCommit, expectedVersion, pushToken);
          } else if (typeof (client as any).commitProposal === 'function') {
            commitResult = await (client as any).commitProposal(proposalToCommit, expectedVersion);
          } else {
            throw new Error('Cloud commit client does not implement commitPlan or commitProposal');
          }

          if (
            commitResult &&
            (commitResult.outcome === 'server_accepted' ||
              commitResult.success === true ||
              commitResult.status === 'success' ||
              commitResult.status === 'ok' ||
              commitResult.httpStatus === 200 ||
              commitResult.httpStatus === 201)
          ) {
            cloudSuccess = true;
          } else {
            cloudError =
              commitResult?.error ??
              (commitResult?.outcome ? `Cloud outcome: ${commitResult.outcome}` : 'Cloud commit rejected or failed');
          }
        } catch (err) {
          cloudError = err instanceof Error ? err.message : String(err);
        }

        if (cloudSuccess) {
          const exportedCalendarEventIds = await this.exportProposalActionsToCalendar(
            executingProposal,
            options
          );
          const completedProposal = await this.proposalRepo.transitionStatus(
            proposalId,
            'executing',
            'executed',
            expectedVersion,
            {
              execution_status: 'success',
              execution_result: JSON.stringify({
                outcome: commitResult?.outcome ?? 'server_accepted',
                approval_id: commitResult?.approvalId ?? proposalId,
                sessions_created: commitResult?.sessionsCreated ?? 1,
                is_idempotent_replay: commitResult?.isIdempotentReplay ?? false,
                ...(exportedCalendarEventIds.length > 0 ? { exportedCalendarEventIds } : {}),
                delivery: commitResult?.delivery ?? {
                  serverPersisted: true,
                  notificationProviderAccepted: false,
                  deviceReceived: 'unknown',
                  userViewed: 'unknown',
                },
              }),
            }
          );

          return {
            success: true,
            proposal: completedProposal,
            message: commitResult?.isIdempotentReplay
              ? `Plan re-committed idempotently (${commitResult.sessionsCreated ?? 1} sessions confirmed).`
              : `Plan committed to cloud successfully (${commitResult?.sessionsCreated ?? 1} sessions created).`,
          };
        }

        // Cloud failure / offline: Log diagnostic details without sensitive credentials
        const sanitizedErrorType = commitResult?.outcome ?? (cloudError ? 'CloudCommitError' : 'UnknownError');
        console.error(
          `[ProposalExecutionService] Cloud commit failed, falling back to local scheduler. Operation: commitPlan, Timestamp: ${new Date().toISOString()}, ErrorType: ${sanitizedErrorType}`
        );

        // Automatic Graceful Local Fallback
        return await this.executeLocalActions(
          proposalId,
          expectedVersion,
          executingProposal,
          {
            isFallback: true,
            cloudError: cloudError || 'Cloud unavailable',
          },
          options
        );
      }

      // 5. Local Execution Path
      return await this.executeLocalActions(
        proposalId,
        expectedVersion,
        executingProposal,
        undefined,
        options
      );
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);

      // Attempt to record failure if proposal is currently in 'executing' status
      try {
        const current = await this.proposalRepo.getById(proposalId);
        if (current && current.status === 'executing') {
          await this.proposalRepo.transitionStatus(
            proposalId,
            'executing',
            'failed',
            undefined,
            {
              execution_status: 'failed',
              execution_result: `Execution failed: ${errorMsg}`,
            }
          );
        }
      } catch {
        // Ignored fallback
      }

      throw err;
    } finally {
      this.executingLocks.delete(proposalId);
    }
  }

  private async exportProposalActionsToCalendar(
    proposal: LocalProposal,
    options?: ProposalExecutionOptions
  ): Promise<string[]> {
    try {
      if (options?.exportToCalendar === false) {
        return [];
      }
      if (options?.exportToCalendar === undefined) {
        const enabled = await AppConfigStore.getItem(CONFIG_KEYS.CALENDAR_EXPORT_ENABLED);
        if (enabled !== 'true') {
          return [];
        }
      }

      const actions: ProposedActionItem[] = JSON.parse(proposal.proposed_actions);
      const exportedIds: string[] = [];

      for (const action of actions) {
        if (action.action_type !== 'create_scheduled_session') {
          continue;
        }
        const startMs = Date.parse(action.scheduled_at);
        const durationMins = action.duration_mins ?? 30;
        if (!Number.isFinite(startMs) || durationMins <= 0) {
          continue;
        }
        try {
          const res = await this.calendarSvc.exportSession({
            actionId: action.id,
            title: action.title,
            startMs,
            durationMins,
          });
          if (res.exported && res.eventId) {
            exportedIds.push(res.eventId);
          }
        } catch {
          // Non-fatal: calendar export never fails proposal execution
        }
      }

      return exportedIds;
    } catch {
      return [];
    }
  }

  /**
   * Helper to execute proposed actions locally via local notification scheduler.
   * Used for both direct local delivery and graceful local fallback when cloud fails.
   */
  private async executeLocalActions(
    proposalId: string,
    expectedVersion: number,
    executingProposal: LocalProposal,
    fallbackContext?: { isFallback: boolean; cloudError?: string },
    options?: ProposalExecutionOptions
  ): Promise<ProposalExecutionResult> {
    const actions: ProposedActionItem[] = JSON.parse(executingProposal.proposed_actions);
    const executedReminderIds: string[] = [];
    const scheduledNotificationIds: string[] = [];

    for (const action of actions) {
      if (action.action_type === 'create_reminder' || action.action_type === 'create_scheduled_session') {
        const expectedDuration =
          action.action_type === 'create_scheduled_session'
            ? (action.duration_mins ?? null)
            : null;

        // A. Persistence via SQLite ReminderRepository with collision verification
        let reminder = await this.reminderRepo.getById(action.id);
        if (reminder) {
          const normalizedActionTime = new Date(action.scheduled_at).toISOString();
          const normalizedReminderTime = new Date(reminder.scheduled_at).toISOString();
          const normalizedActionDuration = expectedDuration;
          const normalizedReminderDuration = reminder.duration_mins ?? null;

          if (
            reminder.title !== action.title ||
            normalizedReminderTime !== normalizedActionTime ||
            normalizedReminderDuration !== normalizedActionDuration
          ) {
            throw new Error(
              `Reminder collision: Existing reminder '${action.id}' parameters do not match action (title: '${reminder.title}' vs '${action.title}', scheduled_at: '${reminder.scheduled_at}' vs '${action.scheduled_at}', duration_mins: ${reminder.duration_mins} vs ${expectedDuration}).`
            );
          }
        } else {
          try {
            reminder = await this.reminderRepo.create({
              id: action.id,
              title: action.title,
              scheduled_at: action.scheduled_at,
              duration_mins: expectedDuration,
              status: 'active',
            });
          } catch (createErr) {
            const existing = await this.reminderRepo.getById(action.id);
            if (existing) {
              const normalizedActionTime = new Date(action.scheduled_at).toISOString();
              const normalizedExistingTime = new Date(existing.scheduled_at).toISOString();
              const normalizedActionDuration = expectedDuration;
              const normalizedExistingDuration = existing.duration_mins ?? null;

              if (
                existing.title === action.title &&
                normalizedExistingTime === normalizedActionTime &&
                normalizedExistingDuration === normalizedActionDuration
              ) {
                reminder = existing;
              } else {
                throw new Error(
                  `Reminder collision: Existing reminder '${action.id}' parameters do not match action after concurrent creation.`
                );
              }
            } else {
              throw createErr;
            }
          }
        }
        executedReminderIds.push(reminder.id);

        // B. OS Notification Scheduling via localScheduler.schedule() or scheduleReminder()
        let schedResult: any;
        if (typeof (this.scheduler as any).schedule === 'function') {
          schedResult = await (this.scheduler as any).schedule(reminder.id);
        } else {
          schedResult = await this.scheduler.scheduleReminder(reminder.id);
        }

        const isSuccess =
          schedResult?.success === true ||
          (schedResult && schedResult.success === undefined && !schedResult.error);

        if (!isSuccess) {
          // Check if notification was already confirmed scheduled
          if (schedResult?.reason === 'already_scheduled' && reminder.notification_id) {
            scheduledNotificationIds.push(reminder.notification_id);
          } else {
            // PARTIAL FAILURE: Reminder was safely persisted to SQLite, but OS notification failed
            const errorDiagnostic = `Reminder persisted locally to SQLite (id: ${reminder.id}), but OS notification scheduling failed: ${schedResult?.error ?? 'Unknown scheduler error'}.`;

            const failedProposal = await this.proposalRepo.transitionStatus(
              proposalId,
              'executing',
              'failed',
              expectedVersion,
              {
                execution_status: 'partial_failure',
                execution_result: errorDiagnostic,
              }
            );

            return {
              success: false,
              isPartialFailure: true,
              proposal: failedProposal,
              message:
                'Partial execution: The reminder is saved in your local database, but the system notification could not be scheduled.',
              error: errorDiagnostic,
            };
          }
        } else {
          if (schedResult?.notificationId) {
            scheduledNotificationIds.push(schedResult.notificationId);
          }
        }
      }
    }

    // Optional non-blocking calendar export
    const exportedCalendarEventIds = await this.exportProposalActionsToCalendar(
      executingProposal,
      options
    );

    // Complete Execution Success
    const isFallback = Boolean(fallbackContext?.isFallback);
    const resultPayload = JSON.stringify({
      outcome: isFallback ? 'executed_with_local_fallback' : 'local_success',
      status: isFallback ? 'executed_with_local_fallback' : 'success',
      fallback: isFallback,
      mode: isFallback ? 'local_fallback' : 'local',
      cloudError: fallbackContext?.cloudError,
      reminderIds: executedReminderIds,
      notificationIds: scheduledNotificationIds,
      ...(exportedCalendarEventIds.length > 0 ? { exportedCalendarEventIds } : {}),
      executedAt: new Date().toISOString(),
    });

    const completedProposal = await this.proposalRepo.transitionStatus(
      proposalId,
      'executing',
      'executed',
      expectedVersion,
      {
        execution_status: 'success',
        execution_result: resultPayload,
      }
    );

    if (isFallback) {
      (completedProposal as any).execution_status = 'executed_with_local_fallback';
    }

    const message = isFallback
      ? `Cloud delivery unavailable (${fallbackContext?.cloudError}). Successfully scheduled locally on this device via graceful local fallback (executed_with_local_fallback).`
      : `Successfully executed: "${completedProposal.title}" is scheduled locally on this device.`;

    return {
      success: true,
      proposal: completedProposal,
      message,
    };
  }

  /**
   * Commits an approved cloud proposal via the CloudCommitClient (Phase 4.6).
   *
   * SECURITY & LIFECYCLE INVARIANTS:
   * 1. Proposal must exist, be in 'approved' status, and have delivery_method === 'cloud'.
   * 2. Version must match expectedVersion exactly.
   * 3. Editing the proposal increments version and resets status to 'pending_approval',
   *    preventing stale revisions from being committed.
   * 4. Idempotency: Uses proposal.id as the stable approval_id.
   * 5. Mutex: Prevents concurrent submissions of the same proposal.
   * 6. Preserves state truthfully on timeout/network failure without creating new operations.
   */
  async commitApprovedCloudProposal(
    proposalId: string,
    expectedVersion: number,
    client: CloudCommitClient = new CloudCommitClient()
  ): Promise<ProposalExecutionResult> {
    if (this.executingLocks.has(proposalId)) {
      throw new Error(
        `Proposal '${proposalId}' is already currently executing. Duplicate submission prevented.`
      );
    }

    this.executingLocks.add(proposalId);

    try {
      const proposal = await this.proposalRepo.getById(proposalId);
      if (!proposal) {
        throw new Error(`Proposal '${proposalId}' not found.`);
      }

      if (proposal.version !== expectedVersion) {
        throw new Error(
          `Version conflict: Proposal is at revision ${proposal.version}, but submission was requested for revision ${expectedVersion}. Please review and approve the latest revision.`
        );
      }

      if (proposal.status !== 'approved') {
        throw new Error(
          `Cannot commit proposal in state '${proposal.status}'. Only 'approved' proposals can be committed to the cloud.`
        );
      }

      if (proposal.delivery_method !== 'cloud') {
        throw new Error(
          `Cannot submit proposal with delivery_method '${proposal.delivery_method}' via cloud commit client. Only 'cloud' proposals are supported.`
        );
      }

      // Transition approved -> executing
      const executingProposal = await this.proposalRepo.transitionStatus(
        proposalId,
        'approved',
        'executing',
        expectedVersion,
        { execution_status: 'pending' }
      );

      const commitResult = await client.commitProposal(executingProposal, expectedVersion);

      if (commitResult.outcome === 'server_accepted') {
        const executedProposal = await this.proposalRepo.transitionStatus(
          proposalId,
          'executing',
          'executed',
          expectedVersion,
          {
            execution_status: 'success',
            execution_result: JSON.stringify({
              outcome: commitResult.outcome,
              approval_id: commitResult.approvalId,
              sessions_created: commitResult.sessionsCreated,
              is_idempotent_replay: commitResult.isIdempotentReplay,
              delivery: commitResult.delivery,
            }),
          }
        );

        return {
          success: true,
          proposal: executedProposal,
          message: commitResult.isIdempotentReplay
            ? `Plan re-committed idempotently (${commitResult.sessionsCreated} sessions confirmed).`
            : `Plan committed to cloud successfully (${commitResult.sessionsCreated} sessions created).`,
        };
      }

      if (commitResult.outcome === 'outcome_unknown') {
        // Ambiguous outcome (timeout or network drop):
        // Preserve executing / pending state with diagnostic without claiming failure or success.
        // Proposal remains tied to original approval_id for future reconciliation.
        const updatedProposal = await this.proposalRepo.update(proposalId, {
          execution_status: 'pending',
          execution_result: JSON.stringify({
            outcome: 'unknown',
            approval_id: commitResult.approvalId,
            is_ambiguous: true,
            error: commitResult.error,
          }),
        });

        return {
          success: false,
          proposal: updatedProposal ?? executingProposal,
          message:
            'Cloud commit outcome is unknown due to network timeout or connection failure. Original operation identity preserved for idempotent retry.',
          isPartialFailure: true,
          error: commitResult.error,
        };
      }

      // Rejection or server error
      const failedProposal = await this.proposalRepo.transitionStatus(
        proposalId,
        'executing',
        'failed',
        expectedVersion,
        {
          execution_status: 'failed',
          execution_result: JSON.stringify({
            outcome: commitResult.outcome,
            approval_id: commitResult.approvalId,
            http_status: commitResult.httpStatus,
            error: commitResult.error,
          }),
        }
      );

      return {
        success: false,
        proposal: failedProposal,
        message: `Cloud commit failed (${commitResult.outcome}): ${commitResult.error ?? 'Unknown error'}`,
        error: commitResult.error,
      };
    } finally {
      this.executingLocks.delete(proposalId);
    }
  }

  /**
   * Safely retries a proposal that experienced a partial failure
   * (e.g. reminder persisted in SQLite, but OS notification scheduling failed).
   */
  async retryFailedProposal(proposalId: string): Promise<ProposalExecutionResult> {
    const proposal = await this.proposalRepo.getById(proposalId);
    if (!proposal) {
      throw new Error(`Proposal '${proposalId}' not found.`);
    }

    if (proposal.status !== 'failed') {
      throw new Error(`Cannot retry proposal in status '${proposal.status}'. Must be in 'failed' status.`);
    }

    if (proposal.execution_status !== 'partial_failure') {
      throw new Error('Can only retry proposals with partial failure where local persistence succeeded.');
    }

    // Transition failed -> executing
    await this.proposalRepo.transitionStatus(
      proposalId,
      'failed',
      'executing',
      proposal.version,
      { execution_status: 'pending' }
    );

    const actions: ProposedActionItem[] = JSON.parse(proposal.proposed_actions);
    const scheduledNotificationIds: string[] = [];

    for (const action of actions) {
      const reminder = await this.reminderRepo.getById(action.id);
      if (!reminder) {
        throw new Error(`Local reminder '${action.id}' missing during recovery.`);
      }

      const expectedDuration =
        action.action_type === 'create_scheduled_session'
          ? (action.duration_mins ?? null)
          : null;

      const normalizedActionTime = new Date(action.scheduled_at).toISOString();
      const normalizedReminderTime = new Date(reminder.scheduled_at).toISOString();
      const normalizedActionDuration = expectedDuration;
      const normalizedReminderDuration = reminder.duration_mins ?? null;

      if (
        reminder.title !== action.title ||
        normalizedReminderTime !== normalizedActionTime ||
        normalizedReminderDuration !== normalizedActionDuration
      ) {
        throw new Error(
          `Reminder collision: Existing reminder '${action.id}' parameters do not match action during retry (title: '${reminder.title}' vs '${action.title}', scheduled_at: '${reminder.scheduled_at}' vs '${action.scheduled_at}', duration_mins: ${reminder.duration_mins} vs ${expectedDuration}).`
        );
      }

      const schedResult = await this.scheduler.scheduleReminder(reminder.id);
      if (!schedResult.success) {
        if (schedResult.reason === 'already_scheduled' && reminder.notification_id) {
          scheduledNotificationIds.push(reminder.notification_id);
        } else {
          const errorDiagnostic = `Retry failed: OS notification could not be scheduled: ${schedResult.error}`;
          const failedProp = await this.proposalRepo.transitionStatus(
            proposalId,
            'executing',
            'failed',
            proposal.version,
            {
              execution_status: 'partial_failure',
              execution_result: errorDiagnostic,
            }
          );
          return {
            success: false,
            isPartialFailure: true,
            proposal: failedProp,
            message: 'Retry failed: Notification still could not be scheduled.',
            error: errorDiagnostic,
          };
        }
      } else if (schedResult.notificationId) {
        scheduledNotificationIds.push(schedResult.notificationId);
      }
    }

    const completedProposal = await this.proposalRepo.transitionStatus(
      proposalId,
      'executing',
      'executed',
      proposal.version,
      {
        execution_status: 'success',
        execution_result: JSON.stringify({
          recoveredAt: new Date().toISOString(),
          notificationIds: scheduledNotificationIds,
        }),
      }
    );

    return {
      success: true,
      proposal: completedProposal,
      message: `Recovery successful: "${completedProposal.title}" notifications have been scheduled.`,
    };
  }

  /**
   * Recovers proposals that were interrupted in the 'executing' status due to an app crash or termination.
   * Runs after database initialization and notification reconciliation.
   * Conservative rules:
   * A. No reminder created -> Mark proposal failed (safe to retry/re-approve).
   * B. Reminder exists, notification missing -> Check if past due. If past due, mark missed & failed. If future, schedule.
   * C. Reminder & notification both exist -> Repair proposal state to executed.
   * D. Notification scheduled but SQLite ID missing -> Matched by reminderId metadata, repair reminder, mark executed.
   * E. Notification scheduling failed -> Mark proposal failed (partial_failure).
   * F. Uncertain outcome -> Expose explicit recovery-required state without speculative re-execution.
   */
  async recoverInterruptedProposals(nowDate: Date = new Date()): Promise<ProposalRecoverySummary> {
    const executing = await this.proposalRepo.listExecuting();
    const summary: ProposalRecoverySummary = {
      recoveredCount: 0,
      repairedCount: 0,
      failedCount: 0,
      details: [],
    };

    if (executing.length === 0) {
      return summary;
    }

    // Enumerate OS scheduled notifications to observe native OS state
    let scheduledOsNotifications: any[] = [];
    let enumerationFailed = false;
    try {
      scheduledOsNotifications = await this.scheduler.getAllScheduledOsNotifications();
    } catch {
      enumerationFailed = true;
    }

    for (const proposal of executing) {
      try {
        if (enumerationFailed) {
          // Case F: Uncertain state because OS notifications could not be queried
          await this.proposalRepo.transitionStatus(
            proposal.id,
            'executing',
            'failed',
            proposal.version,
            {
              execution_status: 'failed',
              execution_result: 'Crash recovery uncertain: unable to enumerate OS notifications. Manual review required.',
            }
          );
          summary.failedCount++;
          summary.details.push({
            proposalId: proposal.id,
            outcome: 'marked_failed',
            reason: 'OS notification enumeration failed',
          });
          continue;
        }

        let actions: ProposedActionItem[] = [];
        try {
          actions = JSON.parse(proposal.proposed_actions);
        } catch {
          actions = [];
        }

        if (actions.length === 0) {
          await this.proposalRepo.transitionStatus(
            proposal.id,
            'executing',
            'failed',
            proposal.version,
            {
              execution_status: 'failed',
              execution_result: 'Crash recovery: proposed actions payload is empty or invalid.',
            }
          );
          summary.failedCount++;
          summary.details.push({
            proposalId: proposal.id,
            outcome: 'marked_failed',
            reason: 'Invalid proposed_actions payload',
          });
          continue;
        }

        let allCompleted = true;
        let anyReminderMissing = false;
        let anyPastDue = false;
        const recoveredReminderIds: string[] = [];
        const recoveredNotificationIds: string[] = [];

        for (const action of actions) {
          const reminder = await this.reminderRepo.getById(action.id);
          if (!reminder) {
            // Case A: Reminder was not persisted before crash
            anyReminderMissing = true;
            allCompleted = false;
            break;
          }

          recoveredReminderIds.push(reminder.id);

          // Find matching OS notification by reminder.notification_id or reminderId metadata
          const matchingOs = scheduledOsNotifications.find(
            (req) =>
              (reminder.notification_id && req.identifier === reminder.notification_id) ||
              (req.content?.data?.reminderId === reminder.id &&
                req.content?.data?.source === 'personal-ai-assistant')
          );

          if (matchingOs) {
            // Case C / D: OS notification exists! Repair SQLite notification_id if needed
            if (reminder.notification_id !== matchingOs.identifier) {
              await this.reminderRepo.update(reminder.id, {
                notification_id: matchingOs.identifier,
              });
            }
            recoveredNotificationIds.push(matchingOs.identifier);
          } else {
            // Case B: Reminder exists, but no OS notification found
            const scheduledTime = new Date(reminder.scheduled_at).getTime();
            const isPastDue = isNaN(scheduledTime) || scheduledTime <= nowDate.getTime();

            if (isPastDue) {
              anyPastDue = true;
              allCompleted = false;
              await this.reminderRepo.update(reminder.id, { status: 'missed' });
            } else {
              // Future reminder: schedule notification
              const schedResult = await this.scheduler.scheduleReminder(reminder.id);
              if (schedResult.success) {
                recoveredNotificationIds.push(schedResult.notificationId);
              } else {
                allCompleted = false;
              }
            }
          }
        }

        if (anyReminderMissing) {
          // Case A: No side effects occurred
          await this.proposalRepo.transitionStatus(
            proposal.id,
            'executing',
            'failed',
            proposal.version,
            {
              execution_status: 'failed',
              execution_result: 'Execution interrupted before reminder was saved. Safe to retry or re-approve.',
            }
          );
          summary.failedCount++;
          summary.details.push({
            proposalId: proposal.id,
            outcome: 'marked_failed',
            reason: 'Interrupted before reminder persistence',
          });
        } else if (allCompleted) {
          // Case C / D / B (scheduled): Confirmed completed
          await this.proposalRepo.transitionStatus(
            proposal.id,
            'executing',
            'executed',
            proposal.version,
            {
              execution_status: 'success',
              execution_result: JSON.stringify({
                reminderIds: recoveredReminderIds,
                notificationIds: recoveredNotificationIds,
                recoveredAt: nowDate.toISOString(),
                recoveryNote: 'Interrupted proposal recovered and verified after restart.',
              }),
            }
          );
          summary.recoveredCount++;
          summary.details.push({
            proposalId: proposal.id,
            outcome: 'repaired_to_executed',
            reason: 'Reminder and notification verified active',
          });
        } else {
          // Case B (past due) / E (scheduling failed): Partial failure
          const reason = anyPastDue
            ? 'Interrupted proposal: reminder is past due. Notification not scheduled.'
            : 'Interrupted proposal: reminder saved in SQLite, but OS notification scheduling failed.';

          await this.proposalRepo.transitionStatus(
            proposal.id,
            'executing',
            'failed',
            proposal.version,
            {
              execution_status: 'partial_failure',
              execution_result: reason,
            }
          );
          summary.failedCount++;
          summary.details.push({
            proposalId: proposal.id,
            outcome: 'marked_partial_failure',
            reason,
          });
        }
      } catch (recoveryErr: any) {
        // Case F: Catch-all safe fallback
        try {
          await this.proposalRepo.transitionStatus(
            proposal.id,
            'executing',
            'failed',
            proposal.version,
            {
              execution_status: 'failed',
              execution_result: `Crash recovery error: ${recoveryErr?.message || String(recoveryErr)}. Manual retry required.`,
            }
          );
        } catch {
          // ignore fallback
        }
        summary.failedCount++;
        summary.details.push({
          proposalId: proposal.id,
          outcome: 'marked_failed',
          reason: recoveryErr?.message || 'Unknown recovery error',
        });
      }
    }

    return summary;
  }
}

export const proposalExecutionService = new ProposalExecutionService();
