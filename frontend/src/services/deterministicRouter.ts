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

const REMINDER_SNOOZE_REGEX =
  /^\s*(?:please\s+)?snooze\s+(?:(?:the\s+)?reminder(?:\s+for|\s+called|\s+to|\s+named)?\s+)?(.+?)\s+(?:for\s+)?([a-z0-9-]+)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?)\s*$/i;

const REMINDER_RESCHEDULE_REGEX =
  /^\s*(?:please\s+)?reschedule\s+(?:(?:the\s+)?reminder(?:\s+for|\s+called|\s+to|\s+named)?\s+)?(.+?)\s+to\s+(.+)\s*$/i;

const MEMORY_REMEMBER_REGEX =
  /^\s*(?:please\s+)?(?:remember\s+that|remember:|note\s+that|keep\s+in\s+mind\s+that)\s+(.+)\s*$/i;

const MEMORY_LIST_REGEX =
  /^\s*(?:please\s+)?(?:what\s+do\s+you\s+remember|show\s+memories|list\s+memories|what\s+are\s+my\s+memories)\s*\??\s*$/i;

const HELP_REGEX =
  /^\s*(?:help|who\s+are\s+you|what\s+can\s+you\s+do|capabilities)\s*\??\s*$/i;

const NUMBER_WORDS: Record<string, number> = {
  a: 1,
  an: 1,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
  thirty: 30,
  forty: 40,
  'forty-five': 45,
  'forty five': 45,
  fifty: 50,
  sixty: 60,
  ninety: 90,
};

export function parseNumberToken(raw: string): number | null {
  const clean = raw.trim().toLowerCase();
  if (/^\d+(?:\.\d+)?$/.test(clean)) {
    return parseFloat(clean);
  }
  return NUMBER_WORDS[clean] ?? null;
}

const WEEKDAY_NAMES: Record<string, number> = {
  sunday: 0,
  sun: 0,
  monday: 1,
  mon: 1,
  tuesday: 2,
  tue: 2,
  tues: 2,
  wednesday: 3,
  wed: 3,
  thursday: 4,
  thu: 4,
  thur: 4,
  thurs: 4,
  friday: 5,
  fri: 5,
  saturday: 6,
  sat: 6,
};

/**
 * Parses time expressions such as:
 * - "in 15 minutes", "in three minutes", "in 1 hour and 30 minutes", "in 30 seconds", "in 2 days"
 * - "at 7 PM", "at 7:30 am", "at 14:00", "at noon", "at midnight"
 * - "tomorrow at 9 AM", "9 PM tomorrow", "next Monday at 9 AM"
 */
export function parseTargetTime(timeExpr: string, referenceTime: Date = new Date()): Date | null {
  const trimmed = timeExpr.trim().toLowerCase();

  // 0. "in half an hour" / "half an hour"
  if (/^(?:in\s+)?half\s+(?:an\s+)?hour$/i.test(trimmed)) {
    const result = new Date(referenceTime.getTime());
    result.setMinutes(result.getMinutes() + 30);
    return result;
  }

  // 1. Relative durations (single or compound): "in 1 hour and 30 minutes", "in 1h 30m", "in 30 seconds", "in 2 days"
  const relBody = trimmed.replace(/^in\s+/i, '').trim();
  const unitTokenRegex =
    /([a-z0-9.-]+(?:\s+five)?)\s*(days?|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?=\s|$|,|and)/gi;
  const relMatches = Array.from(relBody.matchAll(unitTokenRegex));
  if (relMatches.length > 0) {
    const leftover = relBody
      .replace(unitTokenRegex, '')
      .replace(/\b(?:and|,)\b/gi, '')
      .replace(/[,\s]+/g, '')
      .trim();
    if (leftover.length === 0) {
      let totalSeconds = 0;
      let valid = true;
      for (const m of relMatches) {
        const amount = parseNumberToken(m[1]);
        if (amount === null || amount <= 0) {
          valid = false;
          break;
        }
        const u = m[2].toLowerCase();
        if (u.startsWith('d')) {
          totalSeconds += amount * 86400;
        } else if (u.startsWith('h')) {
          totalSeconds += amount * 3600;
        } else if (u.startsWith('m')) {
          totalSeconds += amount * 60;
        } else {
          totalSeconds += amount;
        }
      }
      if (valid && totalSeconds > 0) {
        return new Date(referenceTime.getTime() + Math.round(totalSeconds * 1000));
      }
    }
  }

  // 2. Relative day / weekday: "tomorrow at ...", "... tomorrow", "next Monday at ...", or "at/till/until ..."
  let isTomorrow = false;
  let targetWeekday: number | null = null;
  let forceNextWeek = false;
  let clockStr = trimmed;

  if (clockStr.endsWith(' tomorrow')) {
    isTomorrow = true;
    clockStr = clockStr.slice(0, -' tomorrow'.length).trim();
  }
  if (clockStr.startsWith('tomorrow at ')) {
    isTomorrow = true;
    clockStr = clockStr.replace('tomorrow at ', '').trim();
  } else if (clockStr.startsWith('tomorrow ')) {
    isTomorrow = true;
    clockStr = clockStr.replace('tomorrow ', '').trim();
  } else {
    const weekdayMatch = clockStr.match(
      /^(?:(next|this|on)\s+)?(sunday|sun|monday|mon|tuesday|tue|tues|wednesday|wed|thursday|thu|thur|thurs|friday|fri|saturday|sat)(?:\s+(?:at\s+)?(.+))?$/i
    );
    if (weekdayMatch) {
      forceNextWeek = weekdayMatch[1]?.toLowerCase() === 'next';
      targetWeekday = WEEKDAY_NAMES[weekdayMatch[2].toLowerCase()] ?? null;
      clockStr = weekdayMatch[3]?.trim() || '9:00 am';
    }
  }

  if (/^(?:at|till|until)\s+/i.test(clockStr)) {
    clockStr = clockStr.replace(/^(?:at|till|until)\s+/i, '').trim();
  }

  // Named clock times: "noon", "midnight"
  let hours: number;
  let minutes = 0;
  let meridiem: string | null = null;

  if (clockStr === 'noon') {
    hours = 12;
    meridiem = 'pm';
  } else if (clockStr === 'midnight') {
    hours = 0;
    meridiem = 'am';
  } else {
    // Clock match: "7 PM", "7:30 pm", "19:00", "7am"
    const clockMatch = clockStr.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
    if (!clockMatch) {
      return null;
    }

    hours = parseInt(clockMatch[1], 10);
    minutes = clockMatch[2] ? parseInt(clockMatch[2], 10) : 0;
    meridiem = clockMatch[3] ? clockMatch[3].toLowerCase() : null;

    if (meridiem === 'pm' && hours < 12) {
      hours += 12;
    } else if (meridiem === 'am' && hours === 12) {
      hours = 0;
    }
  }

  const result = new Date(referenceTime.getTime());
  if (targetWeekday !== null) {
    const currentDay = result.getDay();
    let deltaDays = (targetWeekday - currentDay + 7) % 7;
    if (deltaDays === 0 && forceNextWeek) {
      deltaDays = 7;
    } else if (deltaDays === 0) {
      // Check if today's time already passed
      const candidate = new Date(result.getTime());
      candidate.setHours(hours, minutes, 0, 0);
      if (candidate.getTime() <= referenceTime.getTime()) {
        deltaDays = 7;
      }
    }
    result.setDate(result.getDate() + deltaDays);
    result.setHours(hours, minutes, 0, 0);
    return result;
  }

  if (isTomorrow) {
    result.setDate(result.getDate() + 1);
  }
  result.setHours(hours, minutes, 0, 0);

  // If no AM/PM was specified for a 1..11 hour and today's AM has passed, prefer tonight's PM if still in the future
  if (!isTomorrow && !meridiem && hours >= 1 && hours <= 11 && result.getTime() <= referenceTime.getTime()) {
    const pmCandidate = new Date(result.getTime());
    pmCandidate.setHours(hours + 12, minutes, 0, 0);
    if (pmCandidate.getTime() > referenceTime.getTime()) {
      return pmCandidate;
    }
  }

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

  const timeExprPattern =
    '(in\\s+(?:half\\s+(?:an\\s+)?hour|(?:[a-z0-9.-]+\\s+(?:days?|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?:\\s+(?:and\\s+)?[a-z0-9.-]+\\s+(?:days?|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s))*))|(?:tomorrow\\s+(?:at\\s+)?|at\\s+)(?:noon|midnight|\\d{1,2}(?::\\d{2})?\\s*(?:am|pm)?)(?:\\s+tomorrow)?|(?:(?:next|this|on)\\s+)?(?:sunday|sun|monday|mon|tuesday|tue|tues|wednesday|wed|thursday|thu|thur|thurs|friday|fri|saturday|sat)(?:\\s+(?:at\\s+)?(?:noon|midnight|\\d{1,2}(?::\\d{2})?\\s*(?:am|pm)?))?)';

  const timeOnlyMatch = text.match(
    new RegExp(`^\\s*(?:please\\s+)?remind\\s+me\\s+${timeExprPattern}\\s*$`, 'i')
  );

  const timeFirstMatch = text.match(
    new RegExp(`^\\s*(?:please\\s+)?remind\\s+me\\s+${timeExprPattern}\\s+(?:(?:to|on|about|for)\\s+)?(.+)$`, 'i')
  );

  const timerMatch = text.match(
    /(?:^|\b)(?:set|start|create|have|add|need|want)?\s*(?:a\s+|an\s+)?(?:timer|alarm)\s+(?:for|till|until|at|in)\s+(.+)$/i
  );

  const fullCreateMatch = text.match(
    /^\s*(?:please\s+)?remind\s+me(?:\s+to)?\s+(.+?)\s+(?:at|in|tomorrow\s+at)\s+(.+)$/i
  );

  if (timeOnlyMatch) {
    createTimePart = timeOnlyMatch[1].trim();
    createTitle = 'Reminder';
  } else if (timeFirstMatch) {
    createTimePart = timeFirstMatch[1].trim();
    createTitle = timeFirstMatch[2].trim();
  } else if (timerMatch && parseTargetTime(timerMatch[1].trim(), referenceTime)) {
    createTimePart = timerMatch[1].trim();
    createTitle = 'Timer';
  } else if (fullCreateMatch) {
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
          '• Reminders: "Remind me to study at 7 PM", "Remind me to stretch in 20 minutes", "List reminders", "Cancel reminder <title>", "Snooze <title> for 15 minutes", "Reschedule <title> to 8 PM"\n' +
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

    // Helper to resolve reminder target by name/title/id
    const resolveReminderTarget = async (targetRaw: string, actionName: string) => {
      const target = targetRaw.trim().toLowerCase();
      const all = await this.reminderRepo.list();
      const matches = all.filter(
        (r) =>
          r.id.toLowerCase() === target ||
          r.title.toLowerCase().includes(target) ||
          target.includes(r.title.toLowerCase())
      );

      if (matches.length === 0) {
        return {
          errorResponse: `No reminder found matching "${targetRaw}".`,
        };
      }

      // Check if all matches are cancelled (Decision 4: 'cancelled' is rejected)
      const nonCancelled = matches.filter((r) => r.status !== 'cancelled');
      if (nonCancelled.length === 0) {
        return {
          errorResponse: `Cannot ${actionName} reminder "${matches[0].title}" because it is cancelled. Please create a new reminder instead.`,
        };
      }

      // If multiple eligible matches, list them and change nothing (Decision 3)
      if (nonCancelled.length > 1) {
        const lines = nonCancelled.map(
          (r, idx) =>
            `${idx + 1}. "${r.title}" (Status: ${r.status}, Scheduled: ${new Date(r.scheduled_at).toLocaleString()})`
        );
        return {
          errorResponse: `Multiple reminders match "${targetRaw}":\n${lines.join('\n')}\nPlease specify the exact title or ID to ${actionName}.`,
        };
      }

      return { reminder: nonCancelled[0] };
    };

    // --- 3b. Snooze Reminder ---
    const snoozeMatch = text.match(REMINDER_SNOOZE_REGEX);
    if (snoozeMatch) {
      const targetRaw = snoozeMatch[1].trim();
      const amount = parseNumberToken(snoozeMatch[2]);
      const unit = snoozeMatch[3].toLowerCase();

      if (amount === null || amount <= 0) {
        return {
          handled: true,
          route: 'deterministic',
          action: 'snooze_reminder',
          response: `Could not parse snooze duration "${snoozeMatch[2]} ${snoozeMatch[3]}".`,
        };
      }

      try {
        const resolved = await resolveReminderTarget(targetRaw, 'snooze');
        if (resolved.errorResponse) {
          return {
            handled: true,
            route: 'deterministic',
            action: 'snooze_reminder',
            response: resolved.errorResponse,
          };
        }

        const reminder = resolved.reminder!;
        const newDate = new Date(referenceTime.getTime());
        if (unit.startsWith('h')) {
          newDate.setHours(newDate.getHours() + amount);
        } else if (unit.startsWith('s')) {
          newDate.setSeconds(newDate.getSeconds() + amount);
        } else {
          newDate.setMinutes(newDate.getMinutes() + amount);
        }

        if (newDate.getTime() <= referenceTime.getTime()) {
          return {
            handled: true,
            route: 'deterministic',
            action: 'snooze_reminder',
            response: `Cannot snooze "${reminder.title}" to a past or current time (${newDate.toLocaleString()}).`,
          };
        }

        const result = await this.scheduler.rescheduleReminder(reminder.id, newDate);
        if (result.success) {
          return {
            handled: true,
            route: 'deterministic',
            action: 'snooze_reminder',
            response: `Snoozed reminder: "${reminder.title}" for ${amount} ${unit} (new time: ${newDate.toLocaleString()}).`,
          };
        } else {
          return {
            handled: true,
            route: 'deterministic',
            action: 'snooze_reminder',
            error: result.error,
            response: `Failed to snooze reminder: ${result.error}`,
          };
        }
      } catch (err) {
        return {
          handled: true,
          route: 'deterministic',
          action: 'snooze_reminder',
          error: String(err),
          response: `Error snoozing reminder: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    // --- 3c. Reschedule Reminder ---
    const rescheduleMatch = text.match(REMINDER_RESCHEDULE_REGEX);
    if (rescheduleMatch) {
      const targetRaw = rescheduleMatch[1].trim();
      const timeExpr = rescheduleMatch[2].trim();

      try {
        const resolved = await resolveReminderTarget(targetRaw, 'reschedule');
        if (resolved.errorResponse) {
          return {
            handled: true,
            route: 'deterministic',
            action: 'reschedule_reminder',
            response: resolved.errorResponse,
          };
        }

        const reminder = resolved.reminder!;
        const newDate = parseTargetTime(timeExpr, referenceTime);

        if (!newDate) {
          return {
            handled: true,
            route: 'deterministic',
            action: 'reschedule_reminder',
            response: `Could not parse new time "${timeExpr}". Please use a format like "7 PM", "tomorrow at 9 AM", or "in 30 minutes".`,
          };
        }

        if (newDate.getTime() <= referenceTime.getTime()) {
          return {
            handled: true,
            route: 'deterministic',
            action: 'reschedule_reminder',
            response: `Cannot reschedule "${reminder.title}" to a past time (${newDate.toLocaleString()}).`,
          };
        }

        const result = await this.scheduler.rescheduleReminder(reminder.id, newDate);
        if (result.success) {
          return {
            handled: true,
            route: 'deterministic',
            action: 'reschedule_reminder',
            response: `Rescheduled reminder: "${reminder.title}" to ${newDate.toLocaleString()}.`,
          };
        } else {
          return {
            handled: true,
            route: 'deterministic',
            action: 'reschedule_reminder',
            error: result.error,
            response: `Failed to reschedule reminder: ${result.error}`,
          };
        }
      } catch (err) {
        return {
          handled: true,
          route: 'deterministic',
          action: 'reschedule_reminder',
          error: String(err),
          response: `Error rescheduling reminder: ${err instanceof Error ? err.message : String(err)}`,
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
