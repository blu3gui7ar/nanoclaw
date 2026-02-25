import * as Lark from '@larksuiteoapi/node-sdk';
import { ASSISTANT_NAME, FEISHU_APP_ID, FEISHU_APP_SECRET, TRIGGER_PATTERN } from '../config.js';
import { logger } from '../logger.js';
import {
  Channel,
  OnChatMetadata,
  OnInboundMessage,
  RegisteredGroup,
} from '../types.js';

export interface FeiShuChannelOpts {
  onMessage: OnInboundMessage;
  onChatMetadata: OnChatMetadata;
  registeredGroups: () => Record<string, RegisteredGroup>;
}

export class FeiShuChannel implements Channel {
  name = 'feishu';

  private appId: string;
  private appSecret: string;
  private opts: FeiShuChannelOpts;

  private client: Lark.Client;
  private wsClient: Lark.WSClient | null = null;

  constructor(
    appId: string,
    appSecret: string,
    opts: FeiShuChannelOpts,
  ) {
    this.appId = appId;
    this.appSecret = appSecret;
    this.opts = opts;

    // Initialize the Lark client for sending messages
    this.client = new Lark.Client({
      appId: this.appId,
      appSecret: this.appSecret,
      loggerLevel: Lark.LoggerLevel.warn,
    });
  }

  async connect(): Promise<void> {
    // Initialize WebSocket client for long connection mode
    this.wsClient = new Lark.WSClient({
      appId: this.appId,
      appSecret: this.appSecret,
      loggerLevel: Lark.LoggerLevel.info,
    });

    // Start the WebSocket connection with event handlers
    await this.wsClient.start({
      eventDispatcher: new Lark.EventDispatcher({}).register({
        'im.message.receive_v1': async (data) => {
          await this.handleMessage(data);
        },
      }),
    });

    logger.info(
      { appId: this.appId },
      'FeiShu channel connected via WebSocket long connection',
    );
    console.log(`\n  FeiShu connected via WebSocket long connection`);
    console.log(`  No webhook configuration needed.\n`);
  }

  private async handleMessage(data: any): Promise<void> {
    const { message, sender } = data;

    // Only handle text messages
    if (message.message_type !== 'text') {
      logger.debug({ type: message.message_type }, 'Ignoring non-text FeiShu message');
      return;
    }

    const chatJid = `fs:${message.chat_id}`;
    const timestamp = new Date(Number(message.create_time)).toISOString();
    const senderId = sender?.sender_id?.open_id || sender?.sender_id?.user_id || 'unknown';

    // Parse message content
    let content: string;
    try {
      const contentObj = JSON.parse(message.content);
      content = contentObj.text || '';
    } catch {
      content = message.content;
    }

    if (!content) return;

    // Get sender name from the message
    const senderName = sender?.sender_id?.open_id || senderId;

    // Handle @mentions - convert to trigger pattern
    // Check if bot is mentioned in the message
    const mentions = message.mentions || [];
    const isBotMentioned = mentions.some(
      (m: any) => m.id?.open_id === this.appId || m.id?.user_id === this.appId,
    );
    if (isBotMentioned && !TRIGGER_PATTERN.test(content)) {
      content = `@${ASSISTANT_NAME} ${content}`;
    }

    // Determine if it's a group chat
    // chat_id starting with 'oc_' is a group chat, 'ou_' is a private chat
    const isGroup = !message.chat_id.startsWith('ou_');

    // Get chat name
    let chatName = chatJid;
    try {
      const chatInfo = await this.getChatInfo(message.chat_id);
      chatName = chatInfo || chatJid;
    } catch (err) {
      logger.debug({ err, chatId: message.chat_id }, 'Failed to get FeiShu chat info');
    }

    // Store chat metadata for discovery
    this.opts.onChatMetadata(chatJid, timestamp, chatName, 'feishu', isGroup);

    // Only deliver full message for registered groups
    const group = this.opts.registeredGroups()[chatJid];
    if (!group) {
      logger.debug(
        { chatJid, chatName },
        'Message from unregistered FeiShu chat',
      );
      return;
    }

    // Deliver message
    this.opts.onMessage(chatJid, {
      id: message.message_id,
      chat_jid: chatJid,
      sender: senderId,
      sender_name: senderName,
      content,
      timestamp,
      is_from_me: false,
    });

    logger.info(
      { chatJid, chatName, sender: senderName },
      'FeiShu message stored',
    );
  }

  private async getChatInfo(chatId: string): Promise<string | null> {
    try {
      const response = await this.client.im.v1.chat.get({
        path: {
          chat_id: chatId,
        },
      });
      if (response.code === 0 && response.data?.name) {
        return response.data.name;
      }
      return null;
    } catch (err) {
      logger.debug({ err, chatId }, 'Failed to get FeiShu chat info');
      return null;
    }
  }

  async sendMessage(jid: string, text: string): Promise<void> {
    try {
      const chatId = jid.replace(/^fs:/, '');

      const response = await this.client.im.v1.message.create({
        params: {
          receive_id_type: 'chat_id',
        },
        data: {
          receive_id: chatId,
          msg_type: 'text',
          content: JSON.stringify({ text }),
        },
      });

      if (response.code !== 0) {
        throw new Error(`FeiShu API error: ${response.msg}`);
      }

      logger.info({ jid, length: text.length }, 'FeiShu message sent');
    } catch (err) {
      logger.error({ jid, err }, 'Failed to send FeiShu message');
    }
  }

  isConnected(): boolean {
    return this.wsClient !== null;
  }

  ownsJid(jid: string): boolean {
    return jid.startsWith('fs:');
  }

  async disconnect(): Promise<void> {
    // The SDK doesn't have a stop method, so we just clear the reference
    this.wsClient = null;
    logger.info('FeiShu WebSocket disconnected');
  }
}
