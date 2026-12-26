// Negative control used only in a disposable candidate container.
// Change every twentieth HEAD response while retaining the application's own metrics.
import { ServerResponse } from 'node:http';
const original = ServerResponse.prototype.writeHead;
let requests = 0;
ServerResponse.prototype.writeHead = function (status, ...args) {
  if (this.req.method === 'HEAD' && this.req.url === '/api/v1/health' && ++requests % 20 === 0) {
    return original.call(this, 503, ...args);
  }
  return original.call(this, status, ...args);
};
