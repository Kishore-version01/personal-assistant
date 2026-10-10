import { LocalMemoryRetrievalService } from '../services/memoryRetrieval';
import { MemoryRepository } from '../db/repositories/memoryRepository';
import { InMemorySQLiteDatabase } from '../db/inMemoryDatabase';
import { runMigrations } from '../db/schema';

describe('LocalMemoryRetrievalService (Privacy-Bounded Local Memory)', () => {
  let db: InMemorySQLiteDatabase;
  let memoryRepo: MemoryRepository;
  let memoryService: LocalMemoryRetrievalService;

  beforeEach(async () => {
    db = new InMemorySQLiteDatabase();
    await runMigrations(db);
    memoryRepo = new MemoryRepository(async () => db);
    memoryService = new LocalMemoryRetrievalService(memoryRepo);
  });

  describe('Relevance Filtering & Irrelevant Memory Exclusion', () => {
    it('retrieves relevant memories and strictly excludes irrelevant memories', async () => {
      // Seed memories
      await memoryRepo.create({
        memory_type: 'fact',
        content: 'User prefers studying mathematics late in the evening with black coffee.',
      });
      await memoryRepo.create({
        memory_type: 'preference',
        content: 'User favorite sport is basketball and plays on weekends.',
      });
      await memoryRepo.create({
        memory_type: 'fact',
        content: 'User lives in Seattle and works in software engineering.',
      });

      // Search query about studying coffee
      const result = await memoryService.retrieveContext('When should I prepare my coffee before studying?');

      expect(result.totalRetrieved).toBe(1);
      expect(result.entries[0].content).toContain('black coffee');
      expect(result.formattedContext).toContain('black coffee');
      // Irrelevant memories (basketball, Seattle) are strictly excluded
      expect(result.formattedContext).not.toContain('basketball');
      expect(result.formattedContext).not.toContain('Seattle');
    });

    it('PRIVACY INVARIANT: A mathematics request strictly retrieves mathematics memory and never leaks emotional or family memories', async () => {
      await memoryRepo.create({
        memory_type: 'fact',
        content: 'I am preparing for my mathematics exam.',
      });
      await memoryRepo.create({
        memory_type: 'sensitive',
        content: 'I have been struggling emotionally.',
      });
      await memoryRepo.create({
        memory_type: 'sensitive',
        content: 'My family situation is complicated.',
      });

      const result = await memoryService.retrieveContext(
        'Can you give me study strategies for my mathematics exam?'
      );

      // Only the mathematics memory is retrieved
      expect(result.totalRetrieved).toBe(1);
      expect(result.entries[0].content).toBe('I am preparing for my mathematics exam.');
      expect(result.formattedContext).toContain('mathematics exam');

      // The sensitive emotional and family memories are strictly excluded
      expect(result.formattedContext).not.toContain('struggling emotionally');
      expect(result.formattedContext).not.toContain('family situation');
      expect(result.formattedContext).not.toContain('complicated');
    });

    it('returns empty context when no memories match query keywords', async () => {
      await memoryRepo.create({
        memory_type: 'preference',
        content: 'Prefers tea over coffee.',
      });

      const result = await memoryService.retrieveContext('Quantum physics principles and relativity');

      expect(result.totalRetrieved).toBe(0);
      expect(result.entries).toEqual([]);
      expect(result.formattedContext).toBe('');
    });

    it('returns empty context when query consists only of stop words or whitespace', async () => {
      await memoryRepo.create({
        memory_type: 'preference',
        content: 'Prefers dark mode.',
      });

      const result = await memoryService.retrieveContext('the and is or what who');

      expect(result.totalRetrieved).toBe(0);
      expect(result.formattedContext).toBe('');
    });
  });

  describe('Strict Privacy Limits (Item count & Character Budget)', () => {
    it('enforces maximum item count limit (default 3)', async () => {
      for (let i = 1; i <= 6; i++) {
        await memoryRepo.create({
          memory_type: 'fact',
          content: `Programming project task number ${i} is related to Python algorithms.`,
        });
      }

      const result = await memoryService.retrieveContext('Python programming algorithms');

      expect(result.totalRetrieved).toBeLessThanOrEqual(3);
      expect(result.entries.length).toBeLessThanOrEqual(3);
    });

    it('truncates individual items exceeding maxCharsPerItem', async () => {
      const longContent = 'A'.repeat(300) + ' keyword target';
      await memoryRepo.create({
        memory_type: 'note',
        content: longContent,
      });

      const result = await memoryService.retrieveContext('target keyword', {
        maxCharsPerItem: 100,
      });

      expect(result.totalRetrieved).toBe(1);
      expect(result.entries[0].content.length).toBeLessThanOrEqual(104); // 100 + '...'
      expect(result.entries[0].content.endsWith('...')).toBe(true);
    });

    it('enforces maxTotalChars budget across all combined memories', async () => {
      for (let i = 1; i <= 5; i++) {
        await memoryRepo.create({
          memory_type: 'fact',
          content: `Data science research note ${i} about machine learning pipelines and models.`,
        });
      }

      const result = await memoryService.retrieveContext('machine learning research pipelines', {
        maxTotalChars: 120,
      });

      expect(result.formattedContext.length).toBeLessThanOrEqual(200);
    });
  });

  describe('Deleted and Ineligible Memory Exclusion', () => {
    it('excludes deleted memories from retrieval', async () => {
      const mem = await memoryRepo.create({
        memory_type: 'fact',
        content: 'Temporary secret project code name Titan.',
      });

      // Verify searchable initially
      let result = await memoryService.retrieveContext('Titan project');
      expect(result.totalRetrieved).toBe(1);

      // Delete memory
      await memoryRepo.delete(mem.id);

      // Verify deleted memory is completely excluded
      result = await memoryService.retrieveContext('Titan project');
      expect(result.totalRetrieved).toBe(0);
      expect(result.formattedContext).toBe('');
    });
  });
});
