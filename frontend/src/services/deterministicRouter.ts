import { ReminderRepository } from '../db/repositories/reminderRepository';
import { MemoryRepository } from '../db/repositories/memoryRepository';
import { LocalNotificationScheduler } from './localScheduler';

export type RouterRoute = 'deterministic' | 'escalate_to_ai' | 'ask_clarification';

export interface DeterministicRouteResult {
  handled: boolean;
  route: RouterRoute;
  action?: string;
  response?: string;
  error?: string;
}

export interface RouterContext {
  reminderRepo?: ReminderRepository;
  scheduler?: LocalNotificationScheduler;
  memoryRepo?: MemoryRepository;
  now?: Date;
}

/**
 * Deterministic regex patterns for local intent classification.
 */
const REMINDER_CREATE_REGEX =
  /^\s*(?:please\s+)?remind\s+me(?:\s+to)?\s+(.+?)(?:\s+(?:at|in|tomorrow\s+at)\s+(.+))?\s*$/i;

const REMINDER_LIST_REGEX =
  /^\s*(?:please\s+)?(?:show|list|get|what\s+are)\s+(?:all\s+)?(?:my\s+)?reminders\s*\??\s*$/i;

const REMINDER_CANCEL_REGEX =
  /^\s*(?:please\s+)?(?:cancel|delete|remove)\s+(?:the\s+)?reminder(?:\s+for|\s+called|\s+to|\s+named)?\s+(.+)\s*$/i;

const MEMORY_REMEMBER_REGEX =
  /^\s*(?:please\s+)?(?:remember\s+that|remember:|note\s+that|keep\s+in\s+mind\s+that)\s+(.+)\s*$/i;

const MEMORY_LIST_REGEX =
  /^\s*(?:please\s+)?(?:what\s+do\s+you\s+remember|show\s+memories|list\s+memories|what\s+are\s+my\s+memories)\s*\??\s*$/i;

const HELP_REGEX =
  /^\s*(?:help|who\s+are\s+you|what\s+can\s+you\s+do|capabilities)\s*\??\s*$/i;

/**
 * Parses time expressions such as:
 * - "in 15 minutes", "in 2 hours", "in 30 mins"
 * - "at 7 PM", "at 7:30 am", "at 14:00"
 * - "tomorrow at 9 AM"
 */
export function parseTargetTime(timeExpr: string, referenceTime: Date = new Date()): Date | null {
  const trimmed = timeExpr.trim().toLowerCase();

  // 1. Relative duration: "in X minutes/hours"
  const relMatch = trimmed.match(/^(?:in\s+)?(\d+)\s*(minutes?|mins?|hours?|hrs?)$/i);
  if (relMatch) {
    const amount = parseInt(relMatch[1], 10);
    const unit = relMatch[2].toLowerCase();
    const result = new Date(referenceTime.getTime());
    if (unit.startsWith('h')) {
      result.setHours(result.getHours() + amount);
    } else {
      result.setMinutes(result.getMinutes() + amount);
    }
    return result;
  }

  // 2. Relative day: "tomorrow at ..."
  let isTomorrow = false;
  let clockStr = trimmed;
  if (trimmed.startsWith('tomorrow at ')) {
    isTomorrow = true;
    clockStr = trimmed.replace('tomorrow at ', '').trim();
  } else if (trimmed.startsWith('tomorrow ')) {
    isTomorrow = true;
    clockStr = trimmed.replace('tomorrow ', '').trim();
  } else if (trimmed.startsWith('at ')) {
    clockStr = trimmed.replace('at ', '').trim();
  }

  // Clock match: "7 PM", "7:30 pm", "19:00", "7am"
  const clockMatch = clockStr.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
  if (!clockMatch) {
    return null;
  }

  let hours = parseInt(clockMatch[1], 10);
  const minutes = clockMatch[2] ? parseInt(clockMatch[2], 10) : 0;
  const meridiem = clockMatch[3] ? clockMatch[3].toLowerCase() : null;

  if (meridiem === 'pm' && hours < 12) {
    hours += 12;
  } else if (meridiem === 'am' && hours === 12) {
    hours = 0;
  }

  const result = new Date(referenceTime.getTime());
  if (isTomorrow) {
    result.setDate(result.getDate() + 1);
  }
  result.setHours(hours, minutes, 0, 0);

  // If time was today and already passed, default to tomorrow
  if (!isTomorrow && result.getTime() <= referenceTime.getTime()) {
    result.setDate(result.getDate() + 1);
  }

  return result;
}

export interface ParsedReminderIntent {
  title: string;
  targetDate: Date;
}

export function parseReminderIntent(
  text: string,
  referenceTime: Date = new Date()
): ParsedReminderIntent | null {
  let createTitle: string | null = null;
  let createTimePart: string | null = null;

  const fullCreateMatch = text.match(
    /^\s*(?:please\s+)?remind\s+me(?:\s+to)?\s+(.+?)\s+(?:at|in|tomorrow\s+at)\s+(.+)$/i
  );

  if (fullCreateMatch) {
    createTitle = fullCreateMatch[1].trim();
    createTimePart = fullCreateMatch[2].trim();
  } else {
    const simpleCreateMatch = text.match(/^\s*(?:please\s+)?remind\s+me(?:\s+to)?\s+(.+)$/i);
    if (
      simpleCreateMatch &&
      !REMINDER_LIST_REGEX.test(text) &&
      !REMINDER_CANCEL_REGEX.test(text)
    ) {
      createTitle = simpleCreateMatch[1].trim();
    }
  }

  if (!createTitle) {
    return null;
  }

  let targetDate: Date | null = null;
  if (createTimePart) {
    targetDate = parseTargetTime(createTimePart, referenceTime);
  }
  if (!targetDate) {
    targetDate = new Date(referenceTime.getTime() + 60 * 60 * 1000);
  }

  return { title: createTitle, targetDate };
}

/**
 * Lightweight, client-side deterministic router.
 * Evaluates intents strictly on-device before any AI provider is considered.
 */
export class DeterministicRouter {
  private reminderRepo: ReminderRepository;
  private scheduler: LocalNotificationScheduler;
  private memoryRepo: MemoryRepository;

  constructor(context?: RouterContext) {
    this.reminderRepo = context?.reminderRepo ?? new ReminderRepository();
    this.scheduler = context?.scheduler ?? new LocalNotificationScheduler();
    this.memoryRepo = context?.memoryRepo ?? new MemoryRepository();
  }

  /**
   * Evaluates and routes a user query. If deterministically supported,
   * executes the local action and returns a formatted response.
   */
  async routeAndExecute(query: string, referenceTime = new Date()): Promise<DeterministicRouteResult> {
    const text = query.trim();
    if (!text) {
      return {
        handled: true,
        route: 'deterministic',
        response: 'Please enter a message or command.',
      };
    }

    // --- 1. Help & Capabilities ---
    if (HELP_REGEX.test(text)) {
      return {
        handled: true,
        route: 'deterministic',
        action: 'help',
        response:
          'I am your local-first Personal AI Assistant. Here is what I can do locally on your device without cloud connection:\n\n' +
          '• Reminders: "Remind me to study at 7 PM", "Remind me to stretch in 20 minutes", "List reminders", "Cancel reminder <title>"\n' +
          '• Local Memory: "Remember that I like black coffee", "What do you remember?"\n' +
          '• Privacy: Strict Privacy Mode is enforced on-device. When active, zero data leaves your phone.',
      };
    }

    // --- 2. List Reminders ---
    if (REMINDER_LIST_REGEX.test(text)) {
      try {
        const active = await this.reminderRepo.getActiveReminders();
        if (active.length === 0) {
          return {
            handled: true,
            route: 'deterministic',
            action: 'list_reminders',
            response: 'You have no active reminders scheduled.',
          };
        }
        const lines = active.map(
          (r, idx) =>
            `${idx + 1}. "${r.title}" — Scheduled for ${new Date(r.scheduled_at).toLocaleString()}`
        );
        return {
          handled: true,
          route: 'deterministic',
          action: 'list_reminders',
          response: `Active reminders (${active.length}):\n` + lines.join('\n'),
        };
      } catch (err) {
        return {
          handled: true,
          route: 'deterministic',
          error: 'Failed to retrieve reminders from local database.',
          response: 'Could not access local reminders database.',
        };
      }
    }

    // --- 3. Cancel Reminder ---
    const cancelMatch = text.match(REMINDER_CANCEL_REGEX);
    if (cancelMatch) {
      const target = cancelMatch[1].trim().toLowerCase();
      try {
        const active = await this.reminderRepo.getActiveReminders();
        const found = active.find(
          (r) =>
            r.id.toLowerCase() === target ||
            r.title.toLowerCase().includes(target) ||
            target.includes(r.title.toLowerCase())
        );

        if (!found) {
          return {
            handled: true,
            route: 'deterministic',
            action: 'cancel_reminder',
            response: `No active reminder found matching "${cancelMatch[1]}".`,
          };
        }

        const cancelResult = await this.scheduler.cancelReminder(found.id);
        await this.reminderRepo.update(found.id, {
          status: 'cancelled',
          notification_id: null,
        });

        if (cancelResult.success) {
          return {
            handled: true,
            route: 'deterministic',
            action: 'cancel_reminder',
            response: `Cancelled reminder: "${found.title}".`,
          };
        } else {
          return {
            handled: true,
            route: 'deterministic',
            action: 'cancel_reminder',
            response: `Failed to cancel reminder: ${cancelResult.error}`,
          };
        }
      } catch (err) {
        return {
          handled: true,
          route: 'deterministic',
          action: 'cancel_reminder',
          error: String(err),
          response: `Error cancelling reminder in local storage: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    // --- 4. Create Reminder ---
    const parsedReminder = parseReminderIntent(text, referenceTime);
    if (parsedReminder) {
      const { title: createTitle, targetDate } = parsedReminder;

      try {
        const reminder = await this.reminderRepo.create({
          title: createTitle,
          scheduled_at: targetDate.toISOString(),
        });
        const schedResult = await this.scheduler.scheduleReminder(reminder.id);

        if (schedResult.success) {
          return {
            handled: true,
            route: 'deterministic',
            action: 'create_reminder',
            response: `Reminder created: "${createTitle}" scheduled for ${targetDate.toLocaleString()}.`,
          };
        } else {
          return {
            handled: true,
            route: 'deterministic',
            action: 'create_reminder',
            response: `Reminder created locally for "${createTitle}", but notification could not be scheduled: ${schedResult.error ?? 'Unknown error'}`,
          };
        }
      } catch (err) {
        return {
          handled: true,
          route: 'deterministic',
          action: 'create_reminder',
          error: String(err),
          response: `Could not save reminder to local database: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    // --- 5. Remember Fact / Preference ---
    const rememberMatch = text.match(MEMORY_REMEMBER_REGEX);
    if (rememberMatch) {
      const fact = rememberMatch[1].trim();
      try {
        await this.memoryRepo.create({
          memory_type: 'fact',
          content: fact,
        });
        return {
          handled: true,
          route: 'deterministic',
          action: 'create_memory',
          response: `Saved to local memory: "${fact}".`,
        };
      } catch (err) {
        return {
          handled: true,
          route: 'deterministic',
          error: 'Failed to save memory to local database.',
          response: 'Could not save to local memory.',
        };
      }
    }

    // --- 6. List Memories ---
    if (MEMORY_LIST_REGEX.test(text)) {
      try {
        const memories = await this.memoryRepo.list();
        if (memories.length === 0) {
          return {
            handled: true,
            route: 'deterministic',
            action: 'list_memories',
            response: 'No memories saved yet.',
          };
        }
        const lines = memories.map((m, idx) => `${idx + 1}. [${m.memory_type}] ${m.content}`);
        return {
          handled: true,
          route: 'deterministic',
          action: 'list_memories',
          response: `Saved local memories (${memories.length}):\n` + lines.join('\n'),
        };
      } catch (err) {
        return {
          handled: true,
          route: 'deterministic',
          error: 'Failed to read memories.',
          response: 'Could not access local memories database.',
        };
      }
    }

    // --- 7. Escalation to External AI ---
    return {
      handled: false,
      route: 'escalate_to_ai',
    };
  }
}

export const deterministicRouter = new DeterministicRouter();
