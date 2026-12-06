import { randomUUID } from 'node:crypto';
import type { SubagentTaskCapsule, SubagentExecutionResult } from '../../../core/subagent/contracts.js';
import type { CoordinatorEvent } from '../../../core/subagent/subagentCoordinator.js';
import { validSessionId } from '../../shared/fleet.js';
import { MAX_WORKER_OUTPUT_BYTES, MAX_WORKER_RESULT_BYTES, type ObserverMessage } from '../../shared/observer.js';

function bounded(text: string, limit: number): string {
  return Buffer.from(text).subarray(0, limit).toString('utf8').replace(/\ufffd$/, '');
}

export class HazeObserver {
  private sessions = new WeakMap<object, string>();
  private scopes = new WeakMap<object, number>();
  private scope = 0;
  private serial = 0;
  private nonce = randomUUID();
  constructor(private readonly emit: (message: ObserverMessage) => void) {}

  private send(message: ObserverMessage) {
    try { this.emit(message); } catch { /* Observation must not interrupt execution. */ }
  }

  bindSession(prompt: object, durableId: unknown) {
    const durable = validSessionId(durableId);
    const id = durable ? durableId : this.sessions.get(prompt) ?? `ephemeral-${randomUUID()}`;
    if (this.sessions.get(prompt) !== id) {
      this.sessions.set(prompt, id);
      this.send({type: 'session', sessionId: id, durable});
    }
  }

  worker(prompt: object | undefined, coordinator: object, task: SubagentTaskCapsule) {
    const sessionId = prompt && this.sessions.get(prompt);
    if (!sessionId) return;
    let scope = this.scopes.get(coordinator);
    if (scope === undefined) {
      scope = ++this.scope;
      this.scopes.set(coordinator, scope);
    }
    const key = `${this.nonce}:${scope}:${++this.serial}`;
    const at = () => new Date().toISOString();
    let execution: 'settled' | 'quarantined' | undefined;
    let bytes = 0;
    this.send({type: 'worker-created', key, id: task.id, scope, sessionId, mode: task.mode, objective: bounded(task.objective, 4000), at: at()});
    return {
      state: (event: CoordinatorEvent) => {
        if (event.type === 'terminal') execution = event.execution;
        if (execution && event.type === 'started') return;
        this.send({type: 'worker-state', key, state: event.type,
          execution: event.type === 'settled' ? 'settled' : 'execution' in event ? event.execution : undefined,
          termination: 'termination' in event ? event.termination : undefined,
          queueMs: 'queueMs' in event ? event.queueMs : undefined,
          durationMs: 'durationMs' in event ? event.durationMs : undefined, at: at()});
      },
      text: (value: string) => {
        if (execution) return;
        const text = bounded(value, MAX_WORKER_OUTPUT_BYTES - bytes);
        bytes += Buffer.byteLength(text);
        if (text) this.send({type: 'worker-text', key, text, at: at()});
      },
      tool: (name: string | undefined, phase: 'start' | 'end') => {
        if (!execution && name) this.send({type: 'worker-tool', key, name: bounded(name, 200), phase, at: at()});
      },
      result: ({capsule}: SubagentExecutionResult) => {
        const termination = capsule.termination;
        if (!execution) {
          execution = 'settled';
          this.send({type: 'worker-state', key, state: 'terminal', execution, termination, at: at()});
        }
        this.send({type: 'worker-result', key, result: bounded(capsule.deliverable, MAX_WORKER_RESULT_BYTES), termination, execution, at: at()});
      },
    };
  }
}

export type RemoteWorker = NonNullable<ReturnType<HazeObserver['worker']>>;
