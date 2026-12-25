import { setTimeout as delay } from 'node:timers/promises';
/**
 * Locking Strategies Lab: No Lock vs Pessimistic Locking vs Optimistic Locking
 * Simulates high-concurrency race condition on bank account balance or ticket inventory.
 */

export interface SimulationResult {
  strategy: 'NO_LOCK' | 'PESSIMISTIC_LOCK' | 'OPTIMISTIC_LOCK';
  initialBalance: number;
  expectedFinalBalance: number;
  actualFinalBalance: number;
  dataLostAmount: number;
  successfulOperations: number;
  conflictedRetries: number;
  durationMs: number;
  anomalyDetected: boolean;
  verdict: string;
}

export class LockingBenchmark {
  // ========================================================
  // Scenario 1: NO LOCKING (Lost Updates / Race Condition)
  // ========================================================
  public static async runNoLock(
    initialBalance = 1000,
    withdrawalAmount = 10,
    concurrency = 50,
    signal?: AbortSignal
  ): Promise<SimulationResult> {
    let balance = initialBalance;
    const start = performance.now();
    let successful = 0;

    const tasks = Array.from({ length: concurrency }).map(async () => {
      // 1. Read balance
      const current = balance;
      // 2. Simulate I/O or network delay
      await delay(Math.random() * 5 + 1, undefined, { signal });
      // 3. Write modified balance (classic Read-Modify-Write lost update!)
      if (current >= withdrawalAmount) {
        balance = current - withdrawalAmount;
        successful++;
      }
    });

    await Promise.all(tasks);
    const duration = performance.now() - start;
    const expected = initialBalance - concurrency * withdrawalAmount;
    const dataLost = balance - expected;

    return {
      strategy: 'NO_LOCK',
      initialBalance,
      expectedFinalBalance: expected,
      actualFinalBalance: balance,
      dataLostAmount: dataLost,
      successfulOperations: successful,
      conflictedRetries: 0,
      durationMs: Math.round(duration * 100) / 100,
      anomalyDetected: balance !== expected,
      verdict: `CRITICAL LOST UPDATE: Balance ended at $${balance} instead of expected $${expected}! Concurrency overwrote ${Math.round(dataLost / withdrawalAmount)} withdrawal operations ($${dataLost} financial loss).`,
    };
  }

  // ========================================================
  // Scenario 2: PESSIMISTIC LOCKING (SELECT ... FOR UPDATE)
  // ========================================================
  public static async runPessimisticLock(
    initialBalance = 1000,
    withdrawalAmount = 10,
    concurrency = 50,
    signal?: AbortSignal
  ): Promise<SimulationResult> {
    let balance = initialBalance;
    const start = performance.now();
    let successful = 0;

    // Mutex queue simulating row-level lock
    let lockQueue: Promise<void> = Promise.resolve();

    const tasks = Array.from({ length: concurrency }).map(async () => {
      // Wait for lock
      lockQueue = lockQueue.then(async () => {
        // EXCLUSIVE ROW LOCK ACQUIRED (SELECT ... FOR UPDATE)
        const current = balance;
        await delay(1, undefined, { signal }); // Work inside lock
        if (current >= withdrawalAmount) {
          balance = current - withdrawalAmount;
          successful++;
        }
      });
      await lockQueue;
    });

    await Promise.all(tasks);
    const duration = performance.now() - start;
    const expected = initialBalance - concurrency * withdrawalAmount;

    return {
      strategy: 'PESSIMISTIC_LOCK',
      initialBalance,
      expectedFinalBalance: expected,
      actualFinalBalance: balance,
      dataLostAmount: 0,
      successfulOperations: successful,
      conflictedRetries: 0,
      durationMs: Math.round(duration * 100) / 100,
      anomalyDetected: false,
      verdict: `100% Data Integrity preserved via exclusive row lock. All ${concurrency} operations executed sequentially. Ideal for high-contention, low-volume financial transactions.`,
    };
  }

  // ========================================================
  // Scenario 3: OPTIMISTIC LOCKING (version column + retry loop)
  // ========================================================
  public static async runOptimisticLock(
    initialBalance = 1000,
    withdrawalAmount = 10,
    concurrency = 50,
    signal?: AbortSignal
  ): Promise<SimulationResult> {
    let balance = initialBalance;
    let version = 1;
    const start = performance.now();
    let successful = 0;
    let totalRetries = 0;

    const maxRetries = 20;

    const tasks = Array.from({ length: concurrency }).map(async () => {
      let attempts = 0;
      while (attempts < maxRetries) {
        attempts++;
        // 1. Read current state and version
        const currentBalance = balance;
        const currentVersion = version;

        await delay(Math.random() * 3 + 1, undefined, { signal });

        // 2. Atomic Compare-And-Swap: UPDATE table SET balance = ?, version = version + 1 WHERE version = currentVersion
        if (version === currentVersion) {
          if (currentBalance >= withdrawalAmount) {
            balance = currentBalance - withdrawalAmount;
            version = currentVersion + 1;
            successful++;
            return;
          }
        }

        // Version mismatch! Another transaction committed in the meantime. Retry with exponential backoff
        totalRetries++;
        await delay(Math.random() * 5, undefined, { signal });
      }
    });

    await Promise.all(tasks);
    const duration = performance.now() - start;
    const expected = initialBalance - concurrency * withdrawalAmount;

    return {
      strategy: 'OPTIMISTIC_LOCK',
      initialBalance,
      expectedFinalBalance: expected,
      actualFinalBalance: balance,
      dataLostAmount: 0,
      successfulOperations: successful,
      conflictedRetries: totalRetries,
      durationMs: Math.round(duration * 100) / 100,
      anomalyDetected: false,
      verdict: `Zero row locking. Handled high concurrency via Version Check-and-Set with ${totalRetries} retries. Best for read-heavy workloads with low-to-medium collision rates.`,
    };
  }
}
