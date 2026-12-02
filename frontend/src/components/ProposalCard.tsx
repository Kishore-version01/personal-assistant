import React, { useState, useEffect } from 'react';
import {
  StyleSheet,
  Text,
  View,
  TouchableOpacity,
  TextInput,
  ActivityIndicator,
} from 'react-native';
import { LocalProposal, DeliveryMethod, ProposedActionItem } from '../db/types';

export interface ProposalCardProps {
  proposal: LocalProposal;
  onApprove: (
    proposalId: string,
    version: number,
    options?: { exportToCalendar?: boolean }
  ) => Promise<void>;
  onReject: (proposalId: string, version: number) => Promise<void>;
  onEdit?: (
    proposalId: string,
    currentVersion: number,
    edits: {
      title?: string;
      scheduledAt?: string;
      deliveryMethod?: DeliveryMethod;
    }
  ) => Promise<void>;
  onRetry?: (proposalId: string) => Promise<void>;
  isProcessing?: boolean;
  initialEditing?: boolean;
  calendarExportDefault?: boolean;
}

export function ProposalCard({
  proposal,
  onApprove,
  onReject,
  onEdit,
  onRetry,
  isProcessing = false,
  initialEditing = false,
  calendarExportDefault,
}: ProposalCardProps) {
  const [isEditing, setIsEditing] = useState(initialEditing);
  const [editTitle, setEditTitle] = useState(proposal.title.replace(/^Reminder:\s*/i, ''));
  const [editTime, setEditTime] = useState('');
  const [editDeliveryMethod, setEditDeliveryMethod] = useState<DeliveryMethod>(
    proposal.delivery_method || 'cloud'
  );
  const [cardBusy, setCardBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [exportToCalendar, setExportToCalendar] = useState<boolean>(Boolean(calendarExportDefault));
  const [exportTouched, setExportTouched] = useState(false);

  useEffect(() => {
    setExportToCalendar(Boolean(calendarExportDefault));
    setExportTouched(false);
  }, [calendarExportDefault]);

  useEffect(() => {
    setEditTitle(proposal.title.replace(/^Reminder:\s*/i, ''));
    setEditDeliveryMethod(proposal.delivery_method || 'cloud');
  }, [proposal.title, proposal.delivery_method]);

  // Parse actions
  let actions: ProposedActionItem[] = [];
  try {
    actions = JSON.parse(proposal.proposed_actions);
  } catch {
    actions = [];
  }

  // Parse warnings
  let warnings: string[] = [];
  try {
    if (proposal.warnings) {
      warnings = JSON.parse(proposal.warnings);
    }
  } catch {
    warnings = [];
  }

  const firstAction = actions[0];
  const scheduledTimeStr = firstAction && firstAction.scheduled_at
    ? (() => {
        const d = new Date(firstAction.scheduled_at);
        return !isNaN(d.getTime()) ? d.toLocaleString() : String(firstAction.scheduled_at);
      })()
    : null;

  const hasSchedulableSession =
    proposal.proposal_type === 'schedule' ||
    actions.some((a) => a.action_type === 'create_scheduled_session');

  let exportedCalendarCount = 0;
  if (proposal.status === 'executed' && proposal.execution_result) {
    try {
      const parsedResult = JSON.parse(proposal.execution_result);
      if (Array.isArray(parsedResult?.exportedCalendarEventIds)) {
        exportedCalendarCount = parsedResult.exportedCalendarEventIds.length;
      }
    } catch {
      // Ignore non-JSON execution_result
    }
  }

  const handleApprove = async () => {
    if (cardBusy || isProcessing) return;
    setCardBusy(true);
    setLocalError(null);
    try {
      if (hasSchedulableSession && (exportTouched || calendarExportDefault !== undefined)) {
        await onApprove(proposal.id, proposal.version, { exportToCalendar });
      } else {
        await onApprove(proposal.id, proposal.version);
      }
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setCardBusy(false);
    }
  };

  const handleReject = async () => {
    if (cardBusy || isProcessing) return;
    setCardBusy(true);
    setLocalError(null);
    try {
      await onReject(proposal.id, proposal.version);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setCardBusy(false);
    }
  };

  const handleSaveEdit = async () => {
    if (!onEdit || cardBusy || isProcessing) return;
    setCardBusy(true);
    setLocalError(null);
    try {
      const trimmedTitle = editTitle.trim();
      if (!trimmedTitle) {
        throw new Error('Title cannot be empty');
      }

      let parsedDateStr: string | undefined = undefined;
      if (editTime.trim()) {
        const d = new Date(editTime.trim());
        if (isNaN(d.getTime())) {
          throw new Error('Invalid date/time format. Please use ISO or standard format.');
        }
        parsedDateStr = d.toISOString();
      }

      await onEdit(proposal.id, proposal.version, {
        title: trimmedTitle,
        scheduledAt: parsedDateStr,
        deliveryMethod: editDeliveryMethod,
      });
      setIsEditing(false);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setCardBusy(false);
    }
  };

  const handleRetry = async () => {
    if (!onRetry || cardBusy || isProcessing) return;
    setCardBusy(true);
    setLocalError(null);
    try {
      await onRetry(proposal.id);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setCardBusy(false);
    }
  };

  // Status Badge Colors & Labels
  const getStatusBadge = () => {
    switch (proposal.status) {
      case 'pending_approval':
        return { label: '⏳ Awaiting Approval', bg: '#FEF3C7', color: '#B45309' };
      case 'approved':
        return { label: '👍 Approved (Staged)', bg: '#EDE9FE', color: '#6D28D9' };
      case 'executing':
        return { label: '🔄 Executing...', bg: '#E0F2FE', color: '#0369A1' };
      case 'executed':
        return { label: '✅ Executed On-Device', bg: '#DCFCE7', color: '#15803D' };
      case 'failed':
        return {
          label:
            proposal.execution_status === 'partial_failure'
              ? '⚠️ Partial Execution'
              : '❌ Execution Failed',
          bg: '#FEE2E2',
          color: '#B91C1C',
        };
      case 'rejected':
        return { label: '🚫 Rejected', bg: '#F1F5F9', color: '#64748B' };
      case 'invalidated':
        return { label: '⚠️ Invalidated', bg: '#F1F5F9', color: '#64748B' };
      default:
        return { label: proposal.status, bg: '#F1F5F9', color: '#475569' };
    }
  };

  const statusBadge = getStatusBadge();
  const isPending = proposal.status === 'pending_approval';
  const isExecuting = proposal.status === 'executing';
  const isFailed = proposal.status === 'failed';
  const isTerminal =
    proposal.status === 'executed' ||
    proposal.status === 'rejected' ||
    proposal.status === 'invalidated';

  return (
    <View style={styles.cardContainer}>
      {/* Header Row */}
      <View style={styles.cardHeader}>
        <View style={styles.typeBadgeRow}>
          <View style={styles.typeBadge}>
            <Text style={styles.typeBadgeText}>
              {proposal.proposal_type === 'reminder' ? '⏰ Reminder Proposal' : '📅 Schedule Plan'}
            </Text>
          </View>
          <View style={styles.versionBadge}>
            <Text style={styles.versionBadgeText}>v{proposal.version}</Text>
          </View>
        </View>
        <View style={[styles.statusBadge, { backgroundColor: statusBadge.bg }]}>
          <Text style={[styles.statusBadgeText, { color: statusBadge.color }]}>
            {statusBadge.label}
          </Text>
        </View>
      </View>

      {/* Title & Description */}
      <Text style={styles.proposalTitle}>{proposal.title}</Text>
      <Text style={styles.proposalDescription}>{proposal.description}</Text>

      {/* Metadata Badges (Delivery & Feasibility) */}
      <View style={styles.metaRow}>
        <View
          testID="proposal-delivery-badge"
          style={[
            styles.deliveryBadge,
            (proposal.delivery_method || 'cloud') === 'cloud'
              ? styles.deliveryBadgeCloud
              : styles.deliveryBadgeLocal,
          ]}
        >
          <Text
            testID="proposal-delivery-badge-text"
            style={[
              styles.deliveryBadgeText,
              (proposal.delivery_method || 'cloud') === 'cloud'
                ? styles.deliveryTextCloud
                : styles.deliveryTextLocal,
            ]}
          >
            {(proposal.delivery_method || 'cloud') === 'cloud'
              ? '☁️ Cloud Delivery'
              : '📱 Local On-Device Delivery'}
          </Text>
        </View>

        <View
          style={[
            styles.feasibilityBadge,
            proposal.feasibility_status === 'feasible'
              ? styles.feasibilityBadgeOk
              : styles.feasibilityBadgeWarn,
          ]}
        >
          <Text
            style={[
              styles.feasibilityBadgeText,
              proposal.feasibility_status === 'feasible'
                ? styles.feasibilityTextOk
                : styles.feasibilityTextWarn,
            ]}
          >
            {proposal.feasibility_status === 'feasible' ? '✅ Feasible' : '⚠️ Past / Adjusted'}
          </Text>
        </View>
      </View>

      {/* Schedule Detail / Multi-Session Breakdown */}
      {proposal.proposal_type === 'schedule' || actions.length > 1 ? (
        <View style={styles.sessionsContainer}>
          <View style={styles.sessionsHeaderRow}>
            <Text style={styles.sessionsCountText}>
              {`${actions.length} Scheduled Sessions`}
            </Text>
          </View>
          <View style={styles.sessionsList}>
            {actions.map((act, idx) => {
              let actTime = '';
              if (act.scheduled_at) {
                const d = new Date(act.scheduled_at);
                actTime = !isNaN(d.getTime()) ? d.toLocaleString() : String(act.scheduled_at);
              }
              return (
                <View key={act.id || idx} style={styles.sessionItem}>
                  <View style={styles.sessionIndexPill}>
                    <Text style={styles.sessionIndexText}>{idx + 1}</Text>
                  </View>
                  <View style={styles.sessionInfo}>
                    <View style={styles.sessionTitleRow}>
                      <Text style={styles.sessionTitleText}>{act.title}</Text>
                      {act.duration_mins ? (
                        <View style={styles.durationBadge}>
                          <Text style={styles.durationBadgeText}>
                            {`${act.duration_mins} min`}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                    {actTime ? (
                      <Text style={styles.sessionTimeText}>{actTime}</Text>
                    ) : null}
                  </View>
                </View>
              );
            })}
          </View>
        </View>
      ) : scheduledTimeStr ? (
        <View style={styles.scheduleDetailBox}>
          <Text style={styles.scheduleDetailLabel}>Scheduled Time:</Text>
          <Text style={styles.scheduleDetailValue}>{scheduledTimeStr}</Text>
        </View>
      ) : null}

      {/* Warnings & Diagnostics */}
      {warnings.length > 0 && (
        <View style={styles.warningsBox}>
          {warnings.map((w, idx) => (
            <Text key={idx} style={styles.warningItemText}>
              ⚠️ {w}
            </Text>
          ))}
        </View>
      )}

      {/* Execution Diagnostics if Failed */}
      {isFailed && proposal.execution_result && (
        <View style={styles.errorResultBox}>
          <Text style={styles.errorResultTitle}>Execution Diagnostic:</Text>
          <Text style={styles.errorResultText}>{proposal.execution_result}</Text>
        </View>
      )}

      {/* Local Card Error */}
      {localError && (
        <View style={styles.localErrorBox}>
          <Text style={styles.localErrorText}>{localError}</Text>
        </View>
      )}

      {/* Inline Editing Form */}
      {isEditing && (
        <View style={styles.editForm}>
          <Text style={styles.editSectionTitle}>Edit Proposal Parameters (v{proposal.version + 1})</Text>

          <Text style={styles.fieldLabel}>Reminder Title:</Text>
          <TextInput
            style={styles.textInput}
            value={editTitle}
            onChangeText={setEditTitle}
            placeholder="e.g. Study Mathematics"
            placeholderTextColor="#94A3B8"
            editable={!cardBusy}
          />

          <Text style={styles.fieldLabel}>Scheduled ISO Time (optional override):</Text>
          <TextInput
            style={styles.textInput}
            value={editTime}
            onChangeText={setEditTime}
            placeholder="e.g. 2026-10-10T19:00:00Z"
            placeholderTextColor="#94A3B8"
            editable={!cardBusy}
          />

          <Text style={styles.fieldLabel}>Delivery Method:</Text>
          <View style={styles.deliveryToggleRow} accessibilityRole="radiogroup">
            <TouchableOpacity
              testID="proposal-delivery-local-btn"
              accessibilityRole="radio"
              accessibilityState={{ selected: editDeliveryMethod === 'local' }}
              style={[
                styles.toggleBtn,
                editDeliveryMethod === 'local' && styles.toggleBtnActive,
              ]}
              onPress={() => setEditDeliveryMethod('local')}
              disabled={cardBusy}
            >
              <Text
                style={[
                  styles.toggleBtnText,
                  editDeliveryMethod === 'local' && styles.toggleBtnTextActive,
                ]}
              >
                📱 Local Device
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              testID="proposal-delivery-cloud-btn"
              accessibilityRole="radio"
              accessibilityState={{ selected: editDeliveryMethod === 'cloud' }}
              style={[
                styles.toggleBtn,
                editDeliveryMethod === 'cloud' && styles.toggleBtnActive,
              ]}
              onPress={() => setEditDeliveryMethod('cloud')}
              disabled={cardBusy}
            >
              <Text
                style={[
                  styles.toggleBtnText,
                  editDeliveryMethod === 'cloud' && styles.toggleBtnTextActive,
                ]}
              >
                ☁️ Cloud Delivery
              </Text>
            </TouchableOpacity>
          </View>

          <View style={styles.editActionRow}>
            <TouchableOpacity
              style={[styles.saveBtn, cardBusy && styles.btnDisabled]}
              onPress={handleSaveEdit}
              disabled={cardBusy}
            >
              {cardBusy ? (
                <ActivityIndicator size="small" color="#FFFFFF" />
              ) : (
                <Text style={styles.saveBtnText}>Save & Update Revision</Text>
              )}
            </TouchableOpacity>

            <TouchableOpacity
              style={styles.cancelBtn}
              onPress={() => setIsEditing(false)}
              disabled={cardBusy}
            >
              <Text style={styles.cancelBtnText}>Cancel</Text>
            </TouchableOpacity>
          </View>
        </View>
      )}

      {/* Calendar Export Opt-in Toggle for Pending Schedule Proposals */}
      {isPending && hasSchedulableSession && !isEditing && (
        <TouchableOpacity
          testID="proposal-calendar-export-toggle"
          style={[
            styles.calendarExportPill,
            exportToCalendar && styles.calendarExportPillActive,
          ]}
          onPress={() => {
            setExportToCalendar((prev) => !prev);
            setExportTouched(true);
          }}
          disabled={cardBusy || isProcessing}
        >
          <Text
            style={[
              styles.calendarExportText,
              exportToCalendar && styles.calendarExportTextActive,
            ]}
          >
            {exportToCalendar
              ? '📅 Export to device calendar: ON'
              : '📅 Export to device calendar: OFF'}
          </Text>
        </TouchableOpacity>
      )}

      {/* Exported to Device Calendar Badge */}
      {proposal.status === 'executed' && exportedCalendarCount > 0 && (
        <View style={styles.exportedCalendarBadge} testID="proposal-calendar-exported-badge">
          <Text style={styles.exportedCalendarBadgeText}>
            📅 Exported to device calendar
          </Text>
        </View>
      )}

      {/* Action Buttons Row */}
      {!isEditing && (
        <View style={styles.actionsRow}>
          {isPending && (
            <>
              <TouchableOpacity
                testID="proposal-approve-btn"
                style={[styles.approveBtn, (cardBusy || isProcessing) && styles.btnDisabled]}
                onPress={handleApprove}
                disabled={cardBusy || isProcessing}
              >
                {cardBusy ? (
                  <ActivityIndicator size="small" color="#FFFFFF" />
                ) : (
                  <Text style={styles.approveBtnText}>✓ Approve</Text>
                )}
              </TouchableOpacity>

              <TouchableOpacity
                testID="proposal-reject-btn"
                style={[styles.rejectBtn, (cardBusy || isProcessing) && styles.btnDisabled]}
                onPress={handleReject}
                disabled={cardBusy || isProcessing}
              >
                <Text style={styles.rejectBtnText}>✕ Reject</Text>
              </TouchableOpacity>

              {onEdit && (
                <TouchableOpacity
                  testID="proposal-edit-btn"
                  style={[styles.editBtn, (cardBusy || isProcessing) && styles.btnDisabled]}
                  onPress={() => setIsEditing(true)}
                  disabled={cardBusy || isProcessing}
                >
                  <Text style={styles.editBtnText}>✎ Edit</Text>
                </TouchableOpacity>
              )}
            </>
          )}

          {isExecuting && (
            <View style={styles.executingRow}>
              <ActivityIndicator size="small" color="#2563EB" />
              <Text style={styles.executingText}>Executing approved action on-device...</Text>
            </View>
          )}

          {isFailed && proposal.execution_status === 'partial_failure' && onRetry && (
            <TouchableOpacity
              testID="proposal-retry-btn"
              style={[styles.retryBtn, cardBusy && styles.btnDisabled]}
              onPress={handleRetry}
              disabled={cardBusy}
            >
              {cardBusy ? (
                <ActivityIndicator size="small" color="#FFFFFF" />
              ) : (
                <Text style={styles.retryBtnText}>🔄 Retry Notification</Text>
              )}
            </TouchableOpacity>
          )}

          {isTerminal && (
            <View style={styles.terminalStateRow}>
              <Text style={styles.terminalStateText}>
                {proposal.status === 'executed'
                  ? 'Action confirmed and active.'
                  : 'Proposal closed. No further execution allowed.'}
              </Text>
            </View>
          )}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  cardContainer: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    borderRadius: 14,
    padding: 14,
    marginTop: 8,
    marginBottom: 4,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.05,
    shadowRadius: 3,
    elevation: 2,
  },
  cardHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8,
  },
  typeBadgeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  typeBadge: {
    backgroundColor: '#EFF6FF',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
  },
  typeBadgeText: {
    fontSize: 11,
    fontWeight: '700',
    color: '#1D4ED8',
  },
  versionBadge: {
    backgroundColor: '#F1F5F9',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
  },
  versionBadgeText: {
    fontSize: 10,
    fontWeight: '700',
    color: '#64748B',
  },
  statusBadge: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
  },
  statusBadgeText: {
    fontSize: 11,
    fontWeight: '600',
  },
  proposalTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: '#0F172A',
    marginBottom: 4,
  },
  proposalDescription: {
    fontSize: 13,
    lineHeight: 18,
    color: '#475569',
    marginBottom: 8,
  },
  metaRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 8,
  },
  deliveryBadge: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
  },
  deliveryBadgeLocal: {
    backgroundColor: '#DCFCE7',
  },
  deliveryBadgeCloud: {
    backgroundColor: '#E0F2FE',
  },
  deliveryBadgeText: {
    fontSize: 11,
    fontWeight: '600',
  },
  deliveryTextLocal: {
    color: '#15803D',
  },
  deliveryTextCloud: {
    color: '#0369A1',
  },
  feasibilityBadge: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
  },
  feasibilityBadgeOk: {
    backgroundColor: '#F0FDF4',
  },
  feasibilityBadgeWarn: {
    backgroundColor: '#FEF3C7',
  },
  feasibilityBadgeText: {
    fontSize: 11,
    fontWeight: '600',
  },
  feasibilityTextOk: {
    color: '#16A34A',
  },
  feasibilityTextWarn: {
    color: '#D97706',
  },
  scheduleDetailBox: {
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    borderRadius: 8,
    padding: 8,
    marginBottom: 8,
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  scheduleDetailLabel: {
    fontSize: 12,
    fontWeight: '600',
    color: '#64748B',
  },
  scheduleDetailValue: {
    fontSize: 12,
    fontWeight: '700',
    color: '#1E293B',
  },
  sessionsContainer: {
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    borderRadius: 10,
    padding: 10,
    marginBottom: 8,
    gap: 8,
  },
  sessionsHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderBottomWidth: 1,
    borderBottomColor: '#EDF2F7',
    paddingBottom: 6,
  },
  sessionsCountText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#1E293B',
  },
  sessionsList: {
    gap: 6,
  },
  sessionItem: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    borderRadius: 8,
    padding: 8,
  },
  sessionIndexPill: {
    backgroundColor: '#EFF6FF',
    borderRadius: 12,
    width: 20,
    height: 20,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 1,
  },
  sessionIndexText: {
    fontSize: 11,
    fontWeight: '700',
    color: '#2563EB',
  },
  sessionInfo: {
    flex: 1,
    gap: 2,
  },
  sessionTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 6,
  },
  sessionTitleText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#0F172A',
    flex: 1,
  },
  durationBadge: {
    backgroundColor: '#F1F5F9',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
  },
  durationBadgeText: {
    fontSize: 10,
    fontWeight: '600',
    color: '#475569',
  },
  sessionTimeText: {
    fontSize: 11,
    color: '#64748B',
  },
  warningsBox: {
    backgroundColor: '#FEF2F2',
    borderWidth: 1,
    borderColor: '#FEE2E2',
    borderRadius: 8,
    padding: 8,
    marginBottom: 8,
    gap: 4,
  },
  warningItemText: {
    fontSize: 11,
    color: '#991B1B',
    lineHeight: 15,
  },
  errorResultBox: {
    backgroundColor: '#FFF1F2',
    borderWidth: 1,
    borderColor: '#FECDD3',
    borderRadius: 8,
    padding: 8,
    marginBottom: 8,
  },
  errorResultTitle: {
    fontSize: 11,
    fontWeight: '700',
    color: '#BE123C',
    marginBottom: 2,
  },
  errorResultText: {
    fontSize: 11,
    color: '#9F1239',
  },
  localErrorBox: {
    backgroundColor: '#FEF2F2',
    padding: 6,
    borderRadius: 6,
    marginBottom: 8,
  },
  localErrorText: {
    fontSize: 11,
    color: '#B91C1C',
  },
  actionsRow: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 4,
    alignItems: 'center',
  },
  approveBtn: {
    flex: 1,
    backgroundColor: '#16A34A',
    paddingVertical: 8,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  approveBtnText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '700',
  },
  rejectBtn: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#EF4444',
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  rejectBtnText: {
    color: '#EF4444',
    fontSize: 13,
    fontWeight: '600',
  },
  editBtn: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    backgroundColor: '#F1F5F9',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  editBtnText: {
    color: '#334155',
    fontSize: 13,
    fontWeight: '600',
  },
  retryBtn: {
    flex: 1,
    backgroundColor: '#2563EB',
    paddingVertical: 8,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  retryBtnText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '700',
  },
  btnDisabled: {
    opacity: 0.6,
  },
  executingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 4,
  },
  executingText: {
    fontSize: 12,
    color: '#2563EB',
    fontWeight: '500',
  },
  terminalStateRow: {
    paddingVertical: 4,
  },
  terminalStateText: {
    fontSize: 11,
    color: '#64748B',
    fontStyle: 'italic',
  },
  editForm: {
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    borderRadius: 10,
    padding: 10,
    marginTop: 6,
    gap: 6,
  },
  editSectionTitle: {
    fontSize: 12,
    fontWeight: '700',
    color: '#0F172A',
    marginBottom: 4,
  },
  fieldLabel: {
    fontSize: 11,
    fontWeight: '600',
    color: '#475569',
  },
  textInput: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    fontSize: 12,
    color: '#0F172A',
  },
  deliveryToggleRow: {
    flexDirection: 'row',
    gap: 8,
  },
  toggleBtn: {
    flex: 1,
    paddingVertical: 6,
    paddingHorizontal: 8,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: '#CBD5E1',
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
  },
  toggleBtnActive: {
    borderColor: '#2563EB',
    backgroundColor: '#EFF6FF',
  },
  toggleBtnText: {
    fontSize: 11,
    color: '#64748B',
    fontWeight: '600',
  },
  toggleBtnTextActive: {
    color: '#2563EB',
  },
  editActionRow: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 6,
  },
  saveBtn: {
    flex: 1,
    backgroundColor: '#2563EB',
    paddingVertical: 8,
    borderRadius: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  saveBtnText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '700',
  },
  cancelBtn: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    backgroundColor: '#F1F5F9',
    borderRadius: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cancelBtnText: {
    color: '#475569',
    fontSize: 12,
    fontWeight: '600',
  },
  calendarExportPill: {
    marginTop: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#CBD5E1',
    backgroundColor: '#F8FAFC',
    alignSelf: 'flex-start',
  },
  calendarExportPillActive: {
    borderColor: '#2563EB',
    backgroundColor: '#EFF6FF',
  },
  calendarExportText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#475569',
  },
  calendarExportTextActive: {
    color: '#1D4ED8',
  },
  exportedCalendarBadge: {
    marginTop: 8,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6,
    backgroundColor: '#ECFDF5',
    borderWidth: 1,
    borderColor: '#A7F3D0',
    alignSelf: 'flex-start',
  },
  exportedCalendarBadgeText: {
    fontSize: 11,
    fontWeight: '600',
    color: '#047857',
  },
});
