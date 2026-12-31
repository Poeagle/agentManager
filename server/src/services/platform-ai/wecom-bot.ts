import { createHash } from 'crypto';
import { WSClient, type WSClientOptions, type WsFrame } from '@wecom/aibot-node-sdk';
import { getDb } from '../../db/index.js';
import { findUserById } from '../../auth.js';
import { userHasPermission } from '../rbac.js';
import { ChannelError, compactText, getChannel, MAX_CHANNEL_TEXT_LENGTH, type Channel } from './channels.js';
import { acceptChannelMessage } from './ingress.js';
import { subscribeConversation } from './live.js';
import { getBotTransport, setBotTransport, subscribeChannelChanges, type BotTransport, type ChannelConnection } from './channel-runtime.js';
import { MAX_IMAGES, prepareImages, type ImageSource } from './attachments.js';
import { publishMessage } from './live.js';

import {quotedReplyRoute} from './quoted-replies.js';
import {notificationRecipients} from './project-notifications.js';

const silentLogger = {debug() {}, info() {}, warn() {}, error() {}};
export type BotClient = Pick<WSClient, 'on' | 'connect' | 'disconnect' | 'replyStream' | 'sendMessage' | 'uploadMedia' | 'removeAllListeners'>;
export type BotClientFactory = (options: WSClientOptions) => BotClient;
interface Stream {
  messageId: string; userId: string; externalUserId: string; frame: WsFrame; id: string;
  text: string; sent: string; sending: Promise<void> | null; timer?: ReturnType<typeof setTimeout>;
  expires: ReturnType<typeof setTimeout>; unsubscribe: () => void;
}
interface Connection extends BotTransport {
  fingerprint: string; client: BotClient; streams: Map<string, Stream>; stopped: boolean;
  rateStart: number; rateCount: number;
  abort: AbortController;
}

/** A single authenticated socket per bot; SDK owns heartbeats/backoff/ACKs. */
export class WecomBotManager {
  private connections = new Map<string, Connection>();
  private unsubscribe?: () => void;
  private stopped = false;
  constructor(private factory: BotClientFactory = options => new WSClient(options)) {}

  start(): void {
    if (this.unsubscribe) return;
    this.stopped = false;
    this.unsubscribe = subscribeChannelChanges(() => this.reconcile());
    this.reconcile();
  }

  reconcile(): void {
    if (this.stopped) return;
    const enabled = getDb().prepare("SELECT id FROM platform_ai_channels WHERE kind='wecom_bot' AND enabled=1").all() as Array<{id: string}>;
    const ids = new Set(enabled.map(row => row.id));
    for (const id of this.connections.keys()) if (!ids.has(id)) this.close(id);
    for (const {id} of enabled) {
      const channel = getChannel(id)!;
      const fingerprint = createHash('sha256').update(JSON.stringify([channel.config.bot_id, channel.secrets.bot_secret])).digest('hex');
      if (this.connections.get(id)?.fingerprint === fingerprint) continue;
      this.close(id);
      this.open(channel, fingerprint);
    }
  }

  private state(connection: Connection, state: ChannelConnection['state'], message: string): void {
    if (!connection.stopped) connection.status = {state, message, updated_at: new Date().toISOString()};
  }

  private open(channel: Channel, fingerprint: string): void {
    const client = this.factory({botId: channel.config.bot_id, secret: channel.secrets.bot_secret,
      maxReconnectAttempts: -1, maxAuthFailureAttempts: 3, maxReplyQueueSize: 8, requestTimeout: 10000, logger: silentLogger});
    const connection: Connection = {
      fingerprint, client, streams: new Map(), stopped: false, rateStart: 0, rateCount: 0, abort: new AbortController(),
      status: {state: 'connecting', message: '正在连接企业微信', updated_at: new Date().toISOString()},
      deliver: (chatId, content, context, deliveryId) => this.deliver(channel.id, connection, chatId, content, context, deliveryId),
      uploadImage:async(data,filename)=>{
        try{return (await client.uploadMedia(data,{type:'image',filename})).media_id;}
        catch{throw new ChannelError('企微截图上传失败，将按通知队列策略重试',502);}
      },
      sendImage:async(chatId,mediaId)=>{
        try{await client.sendMessage(chatId,{msgtype:'image',image:{media_id:mediaId}});}
        catch{throw new ChannelError('企微截图发送未获确认，将按通知队列策略重试',502);}
      },
    };
    this.connections.set(channel.id, connection); setBotTransport(channel.id, connection);
    client.on('connected', () => this.state(connection, 'authenticating', '连接已建立，正在认证'));
    client.on('authenticated', () => this.state(connection, 'connected', '已连接并通过认证'));
    client.on('reconnecting', () => this.state(connection, 'reconnecting', '连接中断，正在自动重连'));
    client.on('disconnected', () => {
      if (connection.status.state !== 'displaced' && connection.status.state !== 'error') this.state(connection, 'disconnected', '连接已断开');
      for (const stream of [...connection.streams.values()]) this.clearStream(connection, stream);
    });
    client.on('event.disconnected_event', () => this.state(connection, 'displaced', '同一机器人被其他连接占用；请停止另一实例后重连'));
    client.on('error', error => {
      // Never surface SDK error text: remote bodies may echo credentials.
      const code = (error as Error & {code?: string}).code;
      this.state(connection, 'error', code === 'WS_AUTH_FAILURE_EXHAUSTED' ? '认证失败，请检查 Bot ID 与 Secret 后重连' : '连接或认证失败，正在按策略重试');
    });
    client.on('message', frame => {
      if (['text', 'image', 'mixed', 'voice'].includes(frame.body?.msgtype || '')) this.receive(channel.id, connection, frame);
      else if (frame.body?.msgtype !== 'event') this.reject(connection, frame, '当前支持文字、图片、图文消息和单聊语音。');
    });
    try { client.connect(); } catch { this.state(connection, 'error', '无法建立连接，请检查网络和机器人配置'); }
  }

  private allowed(channelId: string, stream: Stream): boolean {
    const user = findUserById(stream.userId);
    const binding = getDb().prepare('SELECT user_id FROM platform_ai_bindings WHERE channel_id=? AND external_user_id=?').get(channelId, stream.externalUserId) as {user_id: string} | undefined;
    return !!user && !user.disabled && userHasPermission(user.id, 'agent_api', 'write') && !!getChannel(channelId)?.enabled && binding?.user_id === user.id;
  }

  private reject(connection: Connection, frame: WsFrame, text: string): void {
    if (connection.stopped || !frame.headers?.req_id) return;
    void connection.client.replyStream(frame, createHash('sha256').update(frame.headers.req_id).digest('hex').slice(0, 32), text, true).catch(() => {});
  }

  private receive(channelId: string, connection: Connection, frame: WsFrame): void {
    if (connection.stopped || connection.status.state !== 'connected') return;
    const now = Date.now();
    if (now - connection.rateStart > 60000) { connection.rateStart = now; connection.rateCount = 0; }
    if (++connection.rateCount > 120) return;
    const body = frame.body;
    const channel = getChannel(channelId);
    if (!channel?.enabled || body?.aibotid !== channel.config.bot_id || !frame.headers?.req_id || frame.headers.req_id.length > 256) return;
    const userId = body.from?.userid, messageId = body.msgid;
    const chatId = body.chattype === 'single' ? userId : body.chattype === 'group' ? body.chatid : null;
    const voice = body.msgtype === 'voice';
    if (voice && body.chattype !== 'single') {
      this.reject(connection, frame, '企微语音仅支持单聊，请在群内改发文字。');
      return;
    }
    const images: ImageSource[] = [];
    const texts: string[] = [];
    const addImage = (value: {url?: unknown; aeskey?: unknown} | undefined) => {
      images.push({url: typeof value?.url === 'string' ? value.url : '', aesKey: typeof value?.aeskey === 'string' ? value.aeskey : ''});
    };
    const addText = (value: unknown) => {if (typeof value === 'string' && value.trim()) texts.push(value.trim());};
    if (body.msgtype === 'text') addText(body.text?.content);
    if (voice) addText(body.voice?.content);
    if (body.msgtype === 'image') addImage(body.image);
    if (body.msgtype === 'mixed' && Array.isArray(body.mixed?.msg_item)) {
      for (const item of body.mixed.msg_item) {
        if (item.msgtype === 'text') addText(item.text?.content);
        if (item.msgtype === 'image') addImage(item.image);
      }
    }
    const quote = voice ? undefined : body.quote;
    const ownImageCount = images.length;
    const quotedTexts: string[] = [];
    if (quote?.msgtype === 'text' && typeof quote.text?.content === 'string') quotedTexts.push(quote.text.content);
    if (quote?.msgtype === 'image') addImage(quote.image);
    if (quote?.msgtype === 'mixed' && Array.isArray(quote.mixed?.msg_item)) {
      for (const item of quote.mixed.msg_item) {
        if (item?.msgtype === 'text' && typeof item.text?.content === 'string') quotedTexts.push(item.text.content);
        if (item?.msgtype === 'image') addImage(item.image);
      }
    }
    const quotedText = quotedTexts.join('\n');
    const quotedImageCount = images.length - ownImageCount;
    const quoteContext = {
      ...(quotedText && {quoted_text:quotedText.slice(0, MAX_CHANNEL_TEXT_LENGTH)}),
      ...(quotedImageCount && {quoted_image_count:quotedImageCount}),
    };
    const text = texts.join('\n') || (images.length ? '请查看我发送的图片。' : '');
    let rejection: string | undefined;
    if (voice && !text) rejection = '企微未提供语音转写，请改发文字或重发语音。';
    else if (voice && text.length > MAX_CHANNEL_TEXT_LENGTH) rejection = `语音转写超过 ${MAX_CHANNEL_TEXT_LENGTH} 字符，请分开发送。`;
    const content = rejection ? '语音消息' : text;
    if (![userId, messageId, chatId].every(value => typeof value === 'string' && value.length > 0 && value.length <= 256) || !content || content.length > MAX_CHANNEL_TEXT_LENGTH) {
      this.reject(connection, frame, `消息格式无效，或文字超过 ${MAX_CHANNEL_TEXT_LENGTH} 字符。`); return;
    }
    try {
      const receiveImages = (id: string) => {
        void prepareImages(id, connection.abort.signal).then(() => publishMessage(id)).catch(() => {});
      };
      if (images.length > MAX_IMAGES) {this.reject(connection, frame, `单条消息最多支持 ${MAX_IMAGES} 张图片，请分开发送。`); return;}
      let directRoute: string | undefined;
      if (quotedText) {
        try {directRoute=quotedReplyRoute(quotedText,{channelId,externalUserId:userId,chatId},body.chattype==='group');}
        catch(error) {
          // Keep a bound user's rejected quote in their existing conversation,
          // without allowing it into the ordinary model queue or host logs.
          const rejection = error instanceof ChannelError ? error.message : '引用通知关联失败';
          const rejected=acceptChannelMessage(channel,{externalUserId:userId,chatId,messageId,content,images,rejection,
            replyInCallback:true,replyContext:{bot_message_id:messageId,...quoteContext}});
          if (images.length) receiveImages(rejected.message_id);
          throw error;
        }
      }
      const result = acceptChannelMessage(channel, {externalUserId: userId, chatId, messageId, content, images, rejection, replyContext: {bot_message_id: messageId,received_at: now,...quoteContext,...directRoute?{direct_route:directRoute}:{}}});
      if (result.duplicate || rejection) return;
      publishMessage(result.message_id);
      // Download expiring media immediately, independently from model queue load.
      if (images.length) receiveImages(result.message_id);
      // A task notification reply only produces errors or the work Agent's answer.
      if(directRoute||result.routed)return;
      if (connection.streams.size >= 100) { this.reject(connection, frame, '指令已接收，将通过后续消息返回结果。'); return; }
      const owner = getDb().prepare('SELECT user_id FROM platform_ai_conversations WHERE id=?').get(result.conversation_id) as {user_id: string};
      const stream: Stream = {messageId, userId: owner.user_id, externalUserId: userId, frame: {headers: {req_id: frame.headers.req_id}},
        id: createHash('sha256').update(`${channelId}:${messageId}`).digest('hex').slice(0, 32), text: '已收到，正在处理…', sent: '', sending: null,
        unsubscribe: () => {}, expires: setTimeout(() => {
          // Close the temporary reply before its lifetime ends. The durable
          // outbox can still send the final answer proactively afterwards.
          void this.finishStream(channelId, connection, stream, '任务仍在处理中，后续结果将另行通知。').catch(() => {});
        }, 4 * 60 * 1000)};
      stream.expires.unref();
      connection.streams.set(messageId, stream);
      stream.unsubscribe = subscribeConversation(result.conversation_id, event => {
        if (event.type !== 'message' || event.message.id !== result.message_id) return;
        if (!this.allowed(channelId, stream)) { this.clearStream(connection, stream); return; }
        if (event.message.status === 'failed') {
          void this.finishStream(channelId, connection, stream, '本轮处理未能完成，请查看后续通知。').catch(() => {}); return;
        }
        if (event.message.status === 'done') {
          // Only the first stream in a shared turn has a final outbox entry.
          if (event.merged) void this.finishStream(channelId, connection, stream, '已合并处理，请查看本轮的统一答复。').catch(() => {});
          return;
        }
        stream.text = String(event.message.partial_content || event.message.progress || '正在处理…');
        if (!stream.timer) {
          stream.timer = setTimeout(() => {stream.timer = undefined; void this.flush(channelId, connection, stream).catch(() => {});}, 1200);
          stream.timer.unref();
        }
      });
      void this.flush(channelId, connection, stream).catch(() => {});
    } catch (error) {
      this.reject(connection, frame, error instanceof ChannelError ? error.message : '接收消息失败，请稍后重试。');
    }
  }

  private async flush(channelId: string, connection: Connection, stream: Stream): Promise<void> {
    if (stream.sending || connection.streams.get(stream.messageId) !== stream || stream.sent === stream.text) return stream.sending || undefined;
    if (!this.allowed(channelId, stream)) { this.clearStream(connection, stream); return; }
    const content = compactText(stream.text, 20000);
    stream.sending = connection.client.replyStream(stream.frame, stream.id, content, false).then(() => { stream.sent = content; }).catch(() => {
      this.clearStream(connection, stream);
    }).finally(() => { stream.sending = null; });
    await stream.sending;
  }

  private async finishStream(channelId: string, connection: Connection, stream: Stream, content: string): Promise<string> {
    if (connection.streams.get(stream.messageId) !== stream) throw new ChannelError('临时回复流已结束', 409);
    // Claim finalization before awaiting an in-flight partial update. A timeout
    // and an outbox delivery must never both finish the same stream.
    connection.streams.delete(stream.messageId);
    clearTimeout(stream.timer); clearTimeout(stream.expires); stream.unsubscribe();
    await stream.sending;
    if (!this.allowed(channelId, stream)) { this.clearStream(connection, stream); throw new ChannelError('渠道或用户绑定已失效', 403, true); }
    const text = compactText(content, 20000);
    try { await connection.client.replyStream(stream.frame, stream.id, text, true); }
    finally { this.clearStream(connection, stream); }
    return text;
  }

  private async deliver(channelId: string, connection: Connection, chatId: string, content: string, context: Record<string, unknown>, _deliveryId: string): Promise<string> {
    const stream = typeof context.bot_message_id === 'string' ? connection.streams.get(context.bot_message_id) : undefined;
    if (stream) {
      try { return await this.finishStream(channelId, connection, stream, content); }
      catch (error) { if (error instanceof ChannelError && error.permanent) throw error; }
      // A temporary reply may have expired. Fall back to an active message.
    }
    const text = compactText(content, 4000);
    try { await connection.client.sendMessage(chatId, {msgtype: 'markdown', markdown: {content: text}}); }
    catch { throw new ChannelError('智能机器人消息未获确认，平台将自动重试', 502); }
    return text;
  }

  private clearStream(connection: Connection, stream: Stream): void {
    clearTimeout(stream.timer); clearTimeout(stream.expires); stream.unsubscribe();
    if (connection.streams.get(stream.messageId) === stream) connection.streams.delete(stream.messageId);
  }

  private close(id: string): void {
    const connection = this.connections.get(id);
    if (!connection) return;
    connection.stopped = true;
    connection.abort.abort();
    for (const stream of [...connection.streams.values()]) this.clearStream(connection, stream);
    connection.client.disconnect(); connection.client.removeAllListeners();
    this.connections.delete(id); setBotTransport(id);
  }

  reconnect(id: string): void { this.close(id); this.reconcile(); }

  /** Explicit administrator preview. Use a fixed public demonstration image;
   * private screenshots are never published to obtain a card image URL. */
  async testImageCard(id:string,userId:string,recipientId:string):Promise<{ok:boolean;message:string}> {
    const recipient=notificationRecipients(userId).find(item=>item.id===recipientId&&item.channel_id===id&&!item.group);
    if(!recipient)throw new ChannelError('请选择绑定当前用户的该机器人接收身份',403,true);
    const connected=await this.test(id);
    if(!connected.ok)throw new ChannelError(connected.message,503);
    // Recheck destination authorization after waiting for connection/auth.
    const current=notificationRecipients(userId).find(item=>item.id===recipientId&&item.channel_id===id&&!item.group);
    const connection=this.connections.get(id);
    if(!current||current.chat_id!==recipient.chat_id||!getChannel(id)?.enabled||connection?.status.state!=='connected')throw new ChannelError('接收身份或机器人连接已变化，请重试',409,true);
    const image='https://wwcdn.weixin.qq.com/node/wework/images/06.a954815a1f.png';
    try {
      await connection.client.sendMessage(current.chat_id,{msgtype:'template_card',template_card:{
        card_type:'news_notice',source:{desc:'Agents 卡片试发',desc_color:1},
        main_title:{title:'文字 + 图片 · 同一张卡片',desc:'图文展示效果测试'},
        card_image:{url:image,aspect_ratio:648/369},
        vertical_content_list:[
          {title:'公开示例图片',desc:'这张图片来自企微官网，用于确认图片和文字是否出现在同一条消息中。'},
          {title:'正文示例',desc:'任务摘要、检查结果可以放在这里，完整内容可通过链接打开。'},
        ],
        card_action:{type:1,url:image},
      }});
    }catch{throw new ChannelError('图文卡片发送未获确认，请先检查企微会话，避免重复试发',502);}
    return {ok:true,message:'图文卡片已获企微确认，请在客户端检查文字和图片是否同条显示'};
  }

  async test(id: string, timeout = 8000): Promise<{ok: boolean; message: string}> {
    // Reuse the existing socket; a second test socket would displace it.
    if (getBotTransport(id)?.status.state !== 'connected') this.reconnect(id);
    const started = Date.now();
    while (!this.stopped && Date.now() - started < timeout) {
      const status = getBotTransport(id)?.status;
      if (status?.state === 'connected') return {ok: true, message: '长连接已建立并通过企业微信认证'};
      if (status?.state === 'displaced') return {ok: false, message: status.message};
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return {ok: false, message: getBotTransport(id)?.status.message || '连接尚未建立，请检查网络、Bot ID 与 Secret'};
  }

  stop(): void {
    this.stopped = true; this.unsubscribe?.(); this.unsubscribe = undefined;
    for (const id of this.connections.keys()) this.close(id);
  }
}
