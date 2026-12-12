import { EventEmitter } from 'node:events';
import { requireNative, type AgentContext } from '../types.js';

// Runtime watches can precede SDK launch and outlive an individual query.
function notifications() {
  const events = new EventEmitter();
  return {
    subscribe(context: AgentContext, changed: () => void) {
      const id = requireNative(context);
      events.on(id, changed);
      return () => { events.off(id, changed); };
    },
    changed(id: string) { events.emit(id); },
  };
}

export const runtimeEvents = notifications();
export const childEvents = notifications();
