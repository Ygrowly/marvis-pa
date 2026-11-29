import { vi } from 'vitest';

// jsdom has no layout engine; MessageList calls scrollIntoView when messages appear.
if (typeof Element !== 'undefined' && typeof Element.prototype.scrollIntoView !== 'function') {
  Element.prototype.scrollIntoView = vi.fn();
}
