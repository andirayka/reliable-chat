// Frames on the WebSocket, shared by the app and the local server.

/** The server refuses longer messages. The app shows them as "failed". */
export const MAX_TEXT_LENGTH = 500;

export type Sender = 'me' | 'contact';

/** A message the server has stored. `seq` is its position in the conversation. */
export type ServerMessage = { seq: number; id: string; sender: Sender; text: string };

export type ClientFrame =
  | { type: 'sync'; afterSeq: number }
  | { type: 'send'; id: string; text: string }
  | { type: 'ping' };

export type ServerFrame =
  | { type: 'page'; messages: ServerMessage[]; headSeq: number; deliveredSeq: number }
  | { type: 'message'; message: ServerMessage }
  | { type: 'ack'; id: string; seq: number }
  | { type: 'reject'; id: string; reason: string }
  | { type: 'receipt'; deliveredSeq: number }
  | { type: 'pong'; headSeq: number; deliveredSeq: number };
