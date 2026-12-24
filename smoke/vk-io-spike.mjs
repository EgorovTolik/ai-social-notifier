// smoke/vk-io-spike.mjs — live-спайк: vk-io group long-poll + send через api.
// Запуск: из корня проекта, env VK_GROUP_TOKEN обязателен.
// ВАЖНО: на время спайка не должно быть второго LP-поллера того же коммьюнити.
import { VK } from 'vk-io';

const token = process.env.VK_GROUP_TOKEN;
if (!token) { console.error('VK_GROUP_TOKEN не задан'); process.exit(1); }
const GROUP_ID = 184236323;

const vk = new VK({ token, pollingGroupId: GROUP_ID, agent: undefined });
let n = 0;
vk.updates.on('message_new', async (ctx) => {
  n++;
  const from = await ctx.user;
  console.log(`[MSG] #${n} from=${from?.id ?? '?'} peer=${ctx.peerId} text=${JSON.stringify(ctx.text)}`);
});
vk.updates.on('error', (err) => console.log('[updates error]', err?.message ?? err));

await vk.updates.startPolling();
console.log(`[spike] polling started group=${GROUP_ID}, ждём сообщения 90с…`);

// один тестовый send через vk-io api (проверка отправки тем же SDK)
try {
  const res = await vk.api.messages.send({ peer_id: 60638058, random_id: Date.now() * 1000, message: '[spike-vk-io] проверка vk-io send' });
  console.log('[send] ok, msg id:', res);
} catch (e) { console.log('[send] FAIL:', e.message); }

const t0 = Date.now();
while (Date.now() - t0 < 90_000) await new Promise((r) => setTimeout(r, 1000));
console.log('[spike] done, принято сообщений:', n);
await vk.off();
