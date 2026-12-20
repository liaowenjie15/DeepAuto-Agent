import { WSClient } from '@larksuiteoapi/node-sdk';

// Imported only by isolated child processes. Resolve the same SDK as the
// packaged client, skip the network handshake and retain the real close().
export function observeOfflineWebSocket() {
  const close = WSClient.prototype.close;
  WSClient.prototype.start = async function () {
    console.log('ws-start');
  };
  WSClient.prototype.close = function (this: WSClient, options) {
    close.call(this, options);
    console.log('ws-close');
  };
}
