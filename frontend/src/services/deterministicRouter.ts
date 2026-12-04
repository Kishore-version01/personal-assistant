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

function stripPolitePrefix(text: string): string {
  return text
    .trim()
    .replace(/^(?:(?:hey|hi|ok(?:ay)?|please|can\s+you|could\s+you|would\s+you|will\s+you)\s*,?\s*)+/i, '')
    .trim();
}

function stripTrailingPunctuation(text: string): string {
  return text.trim().replace(/[.!?]+$/, '').trim();
}

const REMINDER_LIST_REGEX =
  /^(?:(?:show|list|get|what\s+are|what\s+do\s+i\s+have\s+in)\s+(?:all\s+)?(?:my\s+)?reminders|what\s+reminders\s+do\s+i\s+have|my\s+reminders)\s*\??$/i;

const REMINDER_CANCEL_ALL_REGEX =
  /^(?:cancel|delete|remove|clear)\s+(?:all\s+)?(?:my\s+)?reminders?$/i;

const REMINDER_CANCEL_REGEX =
  /^(?:(?:cancel|delete|remove)\s+(?:(?:my|the)\s+)?(?:reminder|timer|alarm)(?:\s+for|\s+called|\s+to|\s+named)?\s+(.+)|(?:cancel|delete|remove)\s+(?:(?:my|the)\s+)?(.+?)\s+(?:reminder|timer|alarm))$/i;

const REMINDER_SNOOZE_REGEX =
  /^snooze\s+(?:(?:the\s+)?(?:reminder|timer|alarm)(?:\s+for|\s+called|\s+to|\s+named)?\s+)?(.+?)\s+(?:for\s+)?([a-z0-9\s-]+?)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?)$/i;

const REMINDER_RESCHEDULE_REGEX =
  /^(?:reschedule|move|push|change)\s+(?:(?:the\s+)?(?:reminder|timer|alarm)(?:\s+for|\s+called|\s+to|\s+named)?\s+)?(.+?)\s+(?:to|for)\s+(.+)$/i;

const MEMORY_REMEMBER_REGEX =
  /^(?:(?:remember\s+that|remember:|note\s+that|keep\s+in\s+mind\s+that|save\s+(?:this\s+)?note:?)\s+(.+)|remember\s+(?!to\b)(.+))$/i;

const MEMORY_FORGET_REGEX =
  /^(?:forget\s+(?:that\s+)?|(?:delete|remove)\s+(?:the\s+)?memory(?:\s+about|\s+for|\s+that)?\s+)(.+)$/i;

const MEMORY_LIST_REGEX =
  /^(?:what\s+do\s+you\s+remember|show\s+memories|list\s+memories|what\s+are\s+my\s+memories)\s*\??$/i;

const HELP_REGEX =
  /^(?:help|who\s+are\s+you|what\s+can\s+you\s+do|capabilities)\s*\??$/i;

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
  if (NUMBER_WORDS[clean] !== undefined) {
    return NUMBER_WORDS[clean];
  }
  // Support "two and a half" / "1 and a half"
  const halfMatch = clean.match(/^(.+?)\s+and\s+(?:a\s+)?half$/);
  if (halfMatch) {
    const base = parseNumberToken(halfMatch[1]);
    if (base !== null) {
      return base + 0.5;
    }
  }
  // Support two-word tens + ones: "twenty five", "thirty-five", etc.
  const compoundMatch = clean.match(/^(twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)[\s-]+(one|two|three|four|five|six|seven|eight|nine)$/);
  if (compoundMatch) {
    const tensMap: Record<string, number> = {
      twenty: 20,
      thirty: 30,
      forty: 40,
      fifty: 50,
      sixty: 60,
      seventy: 70,
      eighty: 80,
      ninety: 90,
    };
    return tensMap[compoundMatch[1]] + NUMBER_WORDS[compoundMatch[2]];
  }
  return null;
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
  const trimmed = stripTrailingPunctuation(timeExpr).toLowerCase();

  // 0. "in half an hour" / "half an hour"
  if (/^(?:in\s+)?half\s+(?:an\s+)?hour$/i.test(trimmed)) {
    const result = new Date(referenceTime.getTime());
    result.setMinutes(result.getMinutes() + 30);
    return result;
  }

  // 1. Relative durations (single or compound): "in 1 hour and 30 minutes", "in twenty five minutes", "in 2 and a half hours"
  const relBody = trimmed.replace(/^in\s+/i, '').trim();
  const unitTokenRegex =
    /((?:[a-z0-9.-]+\s+and\s+(?:a\s+)?half)|(?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)[\s-]+(?:one|two|three|four|five|six|seven|eight|nine))|[a-z0-9.-]+)\s*(days?|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?=\s|$|,|and)/gi;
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

  // 2. Relative day / weekday: "tomorrow at ...", "... tomorrow", "next Monday at ...", "this evening at 7", etc.
  let isTomorrow = false;
  let targetWeekday: number | null = null;
  let forceNextWeek = false;
  let forcedMeridiem: 'am' | 'pm' | null = null;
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

  // Time-of-day qualifiers: "tonight", "this evening", "in the morning", "in the evening", "at night"
  if (/\b(?:tonight|this\s+evening|in\s+the\s+evening|in\s+the\s+afternoon|at\s+night)\b/i.test(clockStr)) {
    forcedMeridiem = 'pm';
    clockStr = clockStr
      .replace(/\b(?:tonight|this\s+evening|in\s+the\s+evening|in\s+the\s+afternoon|at\s+night)\b/gi, '')
      .trim();
  } else if (/\b(?:this\s+morning|in\s+the\s+morning)\b/i.test(clockStr)) {
    forcedMeridiem = 'am';
    clockStr = clockStr.replace(/\b(?:this\s+morning|in\s+the\s+morning)\b/gi, '').trim();
  }

  if (/^(?:at|for|till|until)\s+/i.test(clockStr)) {
    clockStr = clockStr.replace(/^(?:at|for|till|until)\s+/i, '').trim();
  }

  // Named & colloquial clock times: "noon", "midnight", "half past 8", "quarter past 7", "quarter to 9", "9 o'clock", "8 30"
  let hours: number;
  let minutes = 0;
  let meridiem: string | null = forcedMeridiem;

  const colloquialMatch = clockStr.match(/^(half\s+past|quarter\s+past|quarter\s+to)\s+(\d{1,2})(?:\s*(am|pm))?$/i);
  if (clockStr === 'noon') {
    hours = 12;
    meridiem = 'pm';
  } else if (clockStr === 'midnight') {
    hours = 0;
    meridiem = 'am';
  } else if (colloquialMatch) {
    const kind = colloquialMatch[1].toLowerCase().replace(/\s+/g, ' ');
    let h = parseInt(colloquialMatch[2], 10);
    if (colloquialMatch[3]) {
      meridiem = colloquialMatch[3].toLowerCase();
    }
    if (kind === 'half past') {
      minutes = 30;
    } else if (kind === 'quarter past') {
      minutes = 15;
    } else {
      // quarter to H -> (H - 1):45
      h = h === 1 ? 12 : h === 0 ? 23 : h - 1;
      minutes = 45;
    }
    hours = h;
    if (meridiem === 'pm' && hours < 12) hours += 12;
    else if (meridiem === 'am' && hours === 12) hours = 0;
  } else {
    // Strip "o'clock" / "oclock" and allow "8 30" (space) as well as "8:30"
    const normalizedClock = clockStr.replace(/\s*o['’]?clock\b/i, '').trim();
    const clockMatch = normalizedClock.match(/^(\d{1,2})(?:(?::|\s+)(\d{2}))?\s*(am|pm)?$/i);
    if (!clockMatch) {
      return null;
    }

    hours = parseInt(clockMatch[1], 10);
    minutes = clockMatch[2] ? parseInt(clockMatch[2], 10) : 0;
    meridiem = clockMatch[3] ? clockMatch[3].toLowerCase() : forcedMeridiem;

    if (hours > 23 || minutes > 59) {
      return null;
    }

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
  const cleaned = stripTrailingPunctuation(stripPolitePrefix(text));
  if (!cleaned) {
    return null;
  }

  // Normalize "set/add/create/make a reminder (for/to) ..." -> "remind me ..."
  let normalized = cleaned;
  const setReminderMatch = cleaned.match(
    /^(?:set|add|create|make)\s+(?:a\s+|an\s+)?reminder\s+(.+)$/i
  );
  if (setReminderMatch) {
    normalized = `remind me ${setReminderMatch[1].trim()}`;
  }

  let createTitle: string | null = null;
  let createTimePart: string | null = null;

  const timeExprPattern =
    '(in\\s+(?:half\\s+(?:an\\s+)?hour|(?:[a-z0-9.-]+(?:\\s+and\\s+(?:a\\s+)?half|\\s+(?:one|two|three|four|five|six|seven|eight|nine))?\\s+(?:days?|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?:\\s+(?:and\\s+)?[a-z0-9.-]+(?:\\s+and\\s+(?:a\\s+)?half|\\s+(?:one|two|three|four|five|six|seven|eight|nine))?\\s+(?:days?|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s))*))|(?:tomorrow\\s+(?:at\\s+)?|(?:at|for)\\s+)(?:half\\s+past\\s+\\d{1,2}|quarter\\s+(?:past|to)\\s+\\d{1,2}|noon|midnight|\\d{1,2}(?:(?::|\\s+)\\d{2})?\\s*(?:o[\'’]?clock)?\\s*(?:am|pm)?)(?:\\s+(?:tomorrow|tonight|this\\s+evening|this\\s+morning|in\\s+the\\s+morning|in\\s+the\\s+evening|in\\s+the\\s+afternoon|at\\s+night))?|(?:(?:next|this|on)\\s+)?(?:sunday|sun|monday|mon|tuesday|tue|tues|wednesday|wed|thursday|thu|thur|thurs|friday|fri|saturday|sat)(?:\\s+(?:at\\s+)?(?:noon|midnight|\\d{1,2}(?::\\d{2})?\\s*(?:am|pm)?))?)';

  const timeOnlyMatch = normalized.match(
    new RegExp(`^remind\\s+me\\s+${timeExprPattern}$`, 'i')
  );

  const timeFirstMatch = normalized.match(
    new RegExp(`^remind\\s+me\\s+${timeExprPattern}\\s+(?:(?:to|on|about|for)\\s+)?(.+)$`, 'i')
  );

  const timerMatch = normalized.match(
    /(?:^|\b)(?:set|start|create|have|add|need|want)?\s*(?:a\s+|an\s+)?(?:timer|alarm)\s+(?:for|till|until|at|in)\s+(.+)$/i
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
  } else {
    // Scan rightmost valid time separator ("at", "in", "tomorrow at", "for", "on")
    // so titles containing "at" or "in" (e.g. "meet at cafe at 5 PM") stay intact.
    const bodyMatch = normalized.match(/^remind\s+me(?:\s+(?:to|for|about))?\s+(.+)$/i);
    if (
      bodyMatch &&
      !REMINDER_LIST_REGEX.test(cleaned) &&
      !REMINDER_CANCEL_REGEX.test(cleaned) &&
      !REMINDER_CANCEL_ALL_REGEX.test(cleaned)
    ) {
      const body = bodyMatch[1].trim();
      const sepRegex = /\s+(tomorrow\s+at|tomorrow|at|in|for|on)\s+/gi;
      const seps = Array.from(body.matchAll(sepRegex));
      for (let i = seps.length - 1; i >= 0; i--) {
        const sep = seps[i];
        const idx = sep.index ?? 0;
        const keyword = sep[1].toLowerCase();
        const candidateTitle = body.slice(0, idx).trim();
        const rawSuffix = body.slice(idx + sep[0].length).trim();
        const candidateTime =
          keyword === 'tomorrow at' || keyword === 'tomorrow'
            ? `${keyword} ${rawSuffix}`
            : keyword === 'in'
            ? `in ${rawSuffix}`
            : rawSuffix;
        if (candidateTitle && parseTargetTime(candidateTime, referenceTime)) {
          createTitle = candidateTitle;
          createTimePart = candidateTime;
          break;
        }
      }
      if (!createTitle) {
        createTitle = body;
      }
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
    const rawText = query.trim();
    if (!rawText) {
      return {
        handled: true,
        route: 'deterministic',
        response: 'Please enter a message or command.',
      };
    }

    const text = stripTrailingPunctuation(stripPolitePrefix(rawText));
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

    // --- 3a. Cancel All Reminders ---
    if (REMINDER_CANCEL_ALL_REGEX.test(text)) {
      try {
        const active = await this.reminderRepo.getActiveReminders();
        if (active.length === 0) {
          return {
            handled: true,
            route: 'deterministic',
            action: 'cancel_all_reminders',
            response: 'You have no active reminders to cancel.',
          };
        }
        for (const r of active) {
          await this.scheduler.cancelReminder(r.id);
          await this.reminderRepo.update(r.id, {
            status: 'cancelled',
            notification_id: null,
          });
        }
        return {
          handled: true,
          route: 'deterministic',
          action: 'cancel_all_reminders',
          response: `Cancelled all ${active.length} active reminder(s).`,
        };
      } catch (err) {
        return {
          handled: true,
          route: 'deterministic',
          action: 'cancel_all_reminders',
          error: String(err),
          response: `Error cancelling reminders: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    // --- 3. Cancel Reminder ---
    const cancelMatch = text.match(REMINDER_CANCEL_REGEX);
    if (cancelMatch) {
      const targetRaw = (cancelMatch[1] || cancelMatch[2] || '').trim();
      const target = targetRaw.toLowerCase();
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
      const fact = (rememberMatch[1] || rememberMatch[2] || '').trim();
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

    // --- 5b. Forget / Delete Memory ---
    const forgetMatch = text.match(MEMORY_FORGET_REGEX);
    if (forgetMatch) {
      const targetRaw = forgetMatch[1].trim();
      const target = targetRaw.toLowerCase();
      try {
        const memories = await this.memoryRepo.list();
        const found = memories.find(
          (m) =>
            m.id.toLowerCase() === target ||
            m.content.toLowerCase().includes(target) ||
            target.includes(m.content.toLowerCase())
        );
        if (!found) {
          return {
            handled: true,
            route: 'deterministic',
            action: 'delete_memory',
            response: `No saved memory found matching "${targetRaw}".`,
          };
        }
        await this.memoryRepo.delete(found.id);
        return {
          handled: true,
          route: 'deterministic',
          action: 'delete_memory',
          response: `Deleted local memory: "${found.content}".`,
        };
      } catch (err) {
        return {
          handled: true,
          route: 'deterministic',
          action: 'delete_memory',
          error: String(err),
          response: 'Could not delete from local memories database.',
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
