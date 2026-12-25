import { defaultHttpInstance, WSClient } from '@larksuiteoapi/node-sdk';

// 仅供隔离子进程使用。模拟订阅自检的网络层，保留 SDK 的请求构造和真实关闭逻辑。
export function observeOfflineWebSocket() {
  defaultHttpInstance.defaults.adapter = async (config) => {
    const appId = process.env.LARK_APP_ID;
    if (!config.url || !appId) throw new Error('缺少离线飞书请求配置');
    const path = new URL(config.url).pathname;
    const appPath = `/open-apis/application/v6/applications/${appId}`;
    const respond = (data: unknown) => ({
      config,
      data,
      headers: {},
      status: 200,
      statusText: 'OK',
    });
    if (
      config.method === 'post' &&
      path === '/open-apis/auth/v3/tenant_access_token/internal'
    )
      return respond({
        code: 0,
        tenant_access_token: 'synthetic',
        expire: 7200,
      });
    if (config.method === 'get' && path === appPath)
      return respond({
        code: 0,
        data: { app: { app_id: appId, online_version_id: '1' } },
      });
    if (config.method === 'get' && path === `${appPath}/app_versions/1`)
      return respond({
        code: 0,
        data: {
          app_version: {
            app_id: appId,
            version_id: '1',
            events: [
              'im.message.receive_v1',
              'drive.notice.comment_add_v1',
              'card.action.trigger',
            ],
          },
        },
      });
    throw new Error('离线测试收到未预期的飞书请求');
  };
  const close = WSClient.prototype.close;
  WSClient.prototype.start = async function () {
    console.log('ws-start');
  };
  WSClient.prototype.close = function (this: WSClient, options) {
    close.call(this, options);
    console.log('ws-close');
  };
}
