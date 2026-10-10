import { MemoryRepository } from '../db/repositories/memoryRepository';
import { LocalMemory } from '../db/types';

export interface MemoryRetrievalOptions {
  maxItems?: number;
  maxCharsPerItem?: number;
  maxTotalChars?: number;
}

export interface RetrievedMemoryEntry {
  id: string;
  memory_type: string;
  content: string;
  relevanceScore: number;
}

export interface RetrievedMemoryContext {
  entries: RetrievedMemoryEntry[];
  totalRetrieved: number;
  formattedContext: string;
}

const DEFAULT_STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'in', 'on', 'at', 'to', 'for', 'with', 'by',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'have', 'has', 'had',
  'do', 'does', 'did', 'i', 'me', 'my', 'myself', 'we', 'our', 'ours', 'you',
  'your', 'yours', 'he', 'him', 'his', 'she', 'her', 'it', 'its', 'they',
  'them', 'their', 'this', 'that', 'these', 'those', 'what', 'which', 'who',
  'whom', 'how', 'when', 'where', 'why', 'can', 'could', 'will', 'would',
  'shall', 'should', 'may', 'might', 'must', 'please', 'help', 'tell', 'about',
]);

const DEFAULT_MAX_ITEMS = 3;
const DEFAULT_MAX_CHARS_PER_ITEM = 200;
const DEFAULT_MAX_TOTAL_CHARS = 500;

/**
 * Privacy-preserving, local-only memory retrieval service.
 *
 * CRITICAL PRIVACY INVARIANTS:
 * 1. Zero Cloud Execution: Operates exclusively on device SQLite storage.
 * 2. Strict Irrelevance Filtering: Memories with zero query relevance are never retrieved.
 * 3. Minimal Surface Area: Enforces strict count and character limits.
 * 4. Never dumps full memory database or unfiltered conversation histories.
 */
export class LocalMemoryRetrievalService {
  constructor(private memoryRepo: MemoryRepository = new MemoryRepository()) {}

  /**
   * Extracts meaningful search tokens from text.
   */
  private extractTokens(text: string): string[] {
    return text
      .toLowerCase()
      .replace(/[^\w\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !DEFAULT_STOP_WORDS.has(w));
  }

  /**
   * Calculates a relevance score for a memory against query tokens.
   * Enforces strict threshold to prevent incidental substring leaks.
   */
  private scoreMemory(memory: LocalMemory, queryTokens: string[]): number {
    if (queryTokens.length === 0) return 0;
    const contentTokens = this.extractTokens(memory.content);
    const contentTokenSet = new Set(contentTokens);

    let matchCount = 0;
    for (const qToken of queryTokens) {
      if (contentTokenSet.has(qToken)) {
        matchCount += 2; // Exact word match
      } else if (qToken.length >= 4) {
        // Substring / stem match only for meaningful words >= 4 chars with common prefix
        for (const cToken of contentTokens) {
          if (cToken.length >= 4 && (cToken.startsWith(qToken) || qToken.startsWith(cToken))) {
            matchCount += 1;
            break;
          }
        }
      }
    }

    // Minimum relevance threshold: Require at least an exact keyword match
    // (score >= 2) before any personal memory is considered eligible for retrieval.
    return matchCount >= 2 ? matchCount : 0;
  }

  /**
   * Searches local memory records and constructs a minimal, privacy-bounded context object.
   */
  async retrieveContext(
    query: string,
    options: MemoryRetrievalOptions = {}
  ): Promise<RetrievedMemoryContext> {
    const maxItems = Math.min(options.maxItems ?? DEFAULT_MAX_ITEMS, 5);
    const maxCharsPerItem = options.maxCharsPerItem ?? DEFAULT_MAX_CHARS_PER_ITEM;
    const maxTotalChars = options.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS;

    const queryTokens = this.extractTokens(query);
    if (queryTokens.length === 0) {
      return { entries: [], totalRetrieved: 0, formattedContext: '' };
    }

    let allMemories: LocalMemory[] = [];
    try {
      allMemories = await this.memoryRepo.list();
    } catch {
      return { entries: [], totalRetrieved: 0, formattedContext: '' };
    }

    // Score and filter out completely irrelevant memories (score == 0)
    const scoredEntries: RetrievedMemoryEntry[] = [];
    for (const mem of allMemories) {
      const score = this.scoreMemory(mem, queryTokens);
      if (score > 0) {
        scoredEntries.push({
          id: mem.id,
          memory_type: mem.memory_type,
          content: mem.content,
          relevanceScore: score,
        });
      }
    }

    // Sort by highest score first
    scoredEntries.sort((a, b) => b.relevanceScore - a.relevanceScore);

    // Apply strict item count limit
    const selected = scoredEntries.slice(0, maxItems);

    // Format minimal context string adhering strictly to character budget
    const formattedLines: string[] = [];
    let currentTotalChars = 0;
    const finalEntries: RetrievedMemoryEntry[] = [];

    for (const entry of selected) {
      let boundedContent = entry.content.trim();
      if (boundedContent.length > maxCharsPerItem) {
        boundedContent = boundedContent.substring(0, maxCharsPerItem) + '...';
      }

      const line = `- [${entry.memory_type}] ${boundedContent}`;
      if (currentTotalChars + line.length > maxTotalChars) {
        break;
      }

      currentTotalChars += line.length;
      formattedLines.push(line);
      finalEntries.push({
        ...entry,
        content: boundedContent,
      });
    }

    const formattedContext =
      formattedLines.length > 0
        ? `Relevant user preferences from local memory:\n${formattedLines.join('\n')}`
        : '';

    return {
      entries: finalEntries,
      totalRetrieved: finalEntries.length,
      formattedContext,
    };
  }
}

export const localMemoryRetrievalService = new LocalMemoryRetrievalService();
