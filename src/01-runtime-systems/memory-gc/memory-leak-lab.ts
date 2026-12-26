/**
 * Memory Management, Garbage Collection & Leak Debugging Lab
 * Demonstrates V8 heap structure, GC mechanisms (Scavenge vs Mark-Sweep-Compact),
 * and intentional memory leaks with live detection tools.
 */
import v8 from 'node:v8';
import { EventEmitter } from 'node:events';

export interface MemoryReport {
  rssMb: number;
  heapTotalMb: number;
  heapUsedMb: number;
  externalMb: number;
  heapLimitMb: number;
  v8Spaces: Array<{ spaceName: string; sizeMb: number; usedMb: number; availableMb: number }>;
}

export class MemoryDiagnostics {
  public static getReport(): MemoryReport {
    const mem = process.memoryUsage();
    const v8Stats = v8.getHeapStatistics();
    const v8Spaces = v8.getHeapSpaceStatistics().map((s) => ({
      spaceName: s.space_name,
      sizeMb: Math.round((s.space_size / 1024 / 1024) * 100) / 100,
      usedMb: Math.round((s.space_used_size / 1024 / 1024) * 100) / 100,
      availableMb: Math.round((s.space_available_size / 1024 / 1024) * 100) / 100,
    }));

    return {
      rssMb: Math.round((mem.rss / 1024 / 1024) * 100) / 100,
      heapTotalMb: Math.round((mem.heapTotal / 1024 / 1024) * 100) / 100,
      heapUsedMb: Math.round((mem.heapUsed / 1024 / 1024) * 100) / 100,
      externalMb: Math.round((mem.external / 1024 / 1024) * 100) / 100,
      heapLimitMb: Math.round((v8Stats.heap_size_limit / 1024 / 1024) * 100) / 100,
      v8Spaces,
    };
  }

  public static forceGC(): boolean {
    if (global.gc) {
      global.gc();
      return true;
    }
    return false;
  }
}

export class MemoryLeakSimulator {
  private readonly leakyCache = new Map<string, unknown>();
  private readonly leakyEmitter = new EventEmitter();
  private unusedClosureRoot: unknown = null;

  // Pattern 1: Unbounded In-Memory Cache (no LRU, no TTL)
  public simulateUnboundedCacheLeak(items: number = 5000): { added: number; cacheSize: number } {
    for (let i = 0; i < items; i++) {
      const key = `user_session_${Date.now()}_${Math.random()}`;
      // Allocate ~1KB payload per item
      this.leakyCache.set(key, {
        payload: 'X'.repeat(1024),
        timestamp: Date.now(),
        metadata: { ip: '192.168.1.1', agent: 'Mozilla/5.0' },
      });
    }
    return { added: items, cacheSize: this.leakyCache.size };
  }

  // Pattern 2: Dangling Event Listener (holding closure reference to big context)
  public simulateEventListenerLeak(listeners: number = 2000): number {
    for (let i = 0; i < listeners; i++) {
      const largeContext = new Array(1000).fill('dangling_context_leak');
      this.leakyEmitter.on('user_action', () => {
        // Closure retains largeContext indefinitely
        if (largeContext.length < 0) console.log('unreachable');
      });
    }
    return this.leakyEmitter.listenerCount('user_action');
  }

  // Pattern 3: Closure Scope Retention (The Meteor "Star Leak" pattern)
  public simulateClosureScopeLeak(iterations: number = 1000): void {
    for (let i = 0; i < iterations; i++) {
      const originalRoot = this.unusedClosureRoot;
      // oxlint-disable-next-line no-unused-vars -- The unused closure is what causes the leak shown here.
      const unused = () => {
        if (originalRoot) console.log('held');
      };
      this.unusedClosureRoot = {
        longStr: new Array(2000).join('*'),
        someMethod: () => {
          // Because unused shares the parent lexical scope with someMethod,
          // originalRoot is kept in memory!
          return 'hello';
        },
      };
    }
  }

  public clearLeaks(): void {
    this.leakyCache.clear();
    this.leakyEmitter.removeAllListeners();
    this.unusedClosureRoot = null;
    MemoryDiagnostics.forceGC();
  }
}

export async function runMemoryLeakExperiment(): Promise<{
  baseline: MemoryReport;
  afterLeaks: MemoryReport;
  afterCleanup: MemoryReport;
  analysis: {
    heapGrowthMb: number;
    retainedObjects: string;
    v8HeapExplanation: string;
  };
}> {
  MemoryDiagnostics.forceGC();
  const baseline = MemoryDiagnostics.getReport();

  const simulator = new MemoryLeakSimulator();
  simulator.simulateUnboundedCacheLeak(3000);
  simulator.simulateEventListenerLeak(1500);
  simulator.simulateClosureScopeLeak(1000);

  const afterLeaks = MemoryDiagnostics.getReport();

  // Cleanup
  simulator.clearLeaks();
  const afterCleanup = MemoryDiagnostics.getReport();

  return {
    baseline,
    afterLeaks,
    afterCleanup,
    analysis: {
      heapGrowthMb: Math.round((afterLeaks.heapUsedMb - baseline.heapUsedMb) * 100) / 100,
      retainedObjects: 'Simulated 3,000 un-evicted cache keys, 1,500 dangling closures, and 1,000 chained scope objects.',
      v8HeapExplanation:
        'V8 organizes heap into New Space / Young Generation (collected via parallel MinorMC / Cheney-style scavenging) and Old Space (collected via Orinoco concurrent marking, parallel sweeping, and compacting). Leaked objects survive young generation cycles and get promoted to Old Space, causing steadily increasing RSS and eventually OOM crashes.',
    },
  };
}
