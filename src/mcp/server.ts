// src/mcp/server.ts — сборка McpServer + tools (зависимости через DI).
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ToolsDeps } from './tools.js';
import {
  handleTgAsk,
  handleTgCheck,
  handleTgHistory,
  handleTgSend,
  handleTgStatus,
} from './tools.js';

export const SERVER_INSTRUCTIONS = [
  'tg-notifier: мост агентов ↔ мессенджеры (Telegram/VK). Протокол работы:',
  '',
  '1. ПЕРВАЯ отправка сессии требует атрибут `task` (2–3 строки: чем занята сессия и о чём запрос).',
  '   Если инструмент вернул ошибку об отсутствии task — прочитай инструкцию, сгенерируй task и повтори вызов.',
  '   Повторная передача task — обновление описания.',
  '2. tg_send — отчёт/уведомление (fan-out во все каналы, chunking и file-mode делаются демоном). Не блокирует.',
  '3. tg_ask — вопрос пользователю: передай text (+ buttons/timeout_s при необходимости).',
  '   После вызова агент ОСТАНАВЛИВАЕТСЯ — ответ придёт wake-каналом или через tg_check / tg_history.',
  '4. tg_check — inbox сессии (накопленные ответы с прошлой проверки). Используй для poll-фоллбэка.',
  '5. tg_history — история переписки (по ask_id или session_to). format="md" — markdown-рендер.',
  '6. tg_status — каналы, активные asks, агенты, wake-канал.',
  '',
  'Подписи `[agent | task]` на первом сообщении цепочки и `#short` дальше проставляет сам демон.',
  'Не режь текст вручную — демон обрабатывает лимиты сети.',
].join('\n');

export function createMcpServer(deps: ToolsDeps): McpServer {
  const server = new McpServer(
    { name: 'tg-notifier', version: '0.1.0' },
    { instructions: SERVER_INSTRUCTIONS },
  );

  server.registerTool(
    'tg_send',
    {
      description:
        'Отправить отчёт/уведомление во все настроенные каналы (или в channels[]). Fan-out, chunking и file-mode делаются демоном. Первая отправка сессии требует task.',
      inputSchema: {
        text: z.string().describe('Текст сообщения (непустой; допустим пустым только вместе с attachments[])'),
        session_to: z.string().optional().describe('Идентификатор сессии-адресата (по умолчанию "default")'),
        task: z.string().optional().describe('2–3 строки о задаче сессии; обязателен при первой отправке'),
        channels: z.array(z.string()).optional().describe('Целевые каналы (по умолчанию defaultChannels из конфига)'),
        to: z
          .array(z.union([z.string(), z.number()]))
          .optional()
          .describe('Сужение получателей: id или label получателя во всех каналах (по умолчанию — все recipients включённых каналов)'),
        as_file: z.boolean().optional().describe('Принудительно отправить файлом (вложение .txt) вместо текста'),
        attachments: z
          .array(
            z.object({
              path: z.string().describe('Локальный файл (абс/относительный путь от cwd демона)'),
              caption: z.string().optional().describe('Подпись вложения (TG ≤1024 симв.; VK — текст сообщения-подписи)'),
              asImage: z.boolean().optional().describe('TG: sendPhoto вместо sendDocument (VK v1 — всегда doc-пайплайн)'),
            }),
          )
          .optional()
          .describe(
            'Вложения (локальные файлы): каждое — отдельным сообщением цепочки после текста. '
            + 'TG ≤50MB, VK ≤100MB на файл; ≤10 вложений и ≤200MB суммарно на вызов (превышение → failures[], вложения пропускаются); битые пути → failures[]',
          ),
      },
    },
    async (args) => handleTgSend(deps, args),
  );

  server.registerTool(
    'tg_ask',
    {
      description:
        'Задать вопрос пользователю через все настроенные каналы. Не блокирует: после вызова агент завершает ход — ответ придёт wake-каналом или через tg_check/tg_history. Ack-first: получив входящий ответ, сначала короткий ack пользователю tg_send, затем работа.',
      inputSchema: {
        text: z.string().describe('Текст вопроса (непустой; допустим пустым только вместе с attachments[])'),
        session_to: z.string().describe('Идентификатор сессии-адресата'),
        task: z.string().optional().describe('2–3 строки о задаче сессии; обязателен при первой отправке'),
        buttons: z
          .array(z.object({ label: z.string(), data: z.string() }))
          .optional()
          .describe('Inline-кнопки {label, data}; callbackData кодируется как a:<askId>:<data>'),
        timeout_s: z.number().positive().optional().describe('Таймаут ожидания ответа в секундах'),
        channels: z.array(z.string()).optional().describe('Целевые каналы (по умолчанию defaultChannels из конфига)'),
        to: z
          .array(z.union([z.string(), z.number()]))
          .optional()
          .describe('Сужение получателей: id или label получателя во всех каналах (по умолчанию — все recipients включённых каналов)'),
        attachments: z
          .array(
            z.object({
              path: z.string().describe('Локальный файл (абс/относительный путь от cwd демона)'),
              caption: z.string().optional().describe('Подпись вложения (TG ≤1024 симв.; VK — текст сообщения-подписи)'),
              asImage: z.boolean().optional().describe('TG: sendPhoto вместо sendDocument (VK v1 — всегда doc-пайплайн)'),
            }),
          )
          .optional()
          .describe(
            'Вложения (локальные файлы): каждое — отдельным сообщением цепочки после текста. '
            + 'TG ≤50MB, VK ≤100MB на файл; ≤10 вложений и ≤200MB суммарно на вызов (превышение → failures[], вложения пропускаются); битые пути → failures[]',
          ),
      },
    },
    async (args) => handleTgAsk(deps, args),
  );

  server.registerTool(
    'tg_check',
    {
      description:
        'Inbox сессии: записи from:user/system из истории с прошлой проверки. Помечает прочитанным. Не блокирует. Ack-first: при непустом inbox сначала короткий ack пользователю tg_send, затем обработка.',
      inputSchema: {
        session_to: z.string().optional().describe('Идентификатор сессии (по умолчанию "default")'),
      },
    },
    async (args) => handleTgCheck(deps, args),
  );

  server.registerTool(
    'tg_history',
    {
      description: 'История переписки по ask_id (приоритетнее) или по session_to. format="md" — markdown-рендер.',
      inputSchema: {
        ask_id: z.string().optional().describe('ID ask (ask_...). Приоритетнее session_to.'),
        session_to: z.string().optional().describe('Идентификатор сессии (по умолчанию "default")'),
        format: z.enum(['json', 'md']).optional().describe('Формат ответа (default json)'),
      },
    },
    async (args) => handleTgHistory(deps, args),
  );

  server.registerTool(
    'tg_status',
    {
      description: 'Статус демона: каналы (enabled/capabilities), активные asks (pending+overdue), агенты, wake-канал и наличие pi-intercom.',
      inputSchema: {},
    },
    async () => handleTgStatus(deps),
  );

  return server;
}
