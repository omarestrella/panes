// Shapes from the Rex control API, revision 24 (GET /llms.txt on the target server).
// Only the fields this client reads are typed; unknown fields are ignored, per the spec.

export const API_REVISION = 24;
export const SUBPROTOCOL = "rex.control.v1";

export type Rect = [x: number, y: number, w: number, h: number];

export interface LayoutNode {
  rect: Rect;
  block_id?: string | null;
  split?: {
    split_id: string | null;
    direction: string; // "horizontal" | "vertical"; unknown draws as horizontal
    ratio: number;
    before: LayoutNode;
    after: LayoutNode;
  } | null;
}

export interface ViewBlock {
  block_id: string | null;
  label?: string;
  creator_name?: string;
  flavor?: string;
  host_id?: string;
  owner?: string | null;
}

export interface ViewLayer {
  layer_id: string | null;
  kind: string; // "tiled" | "floating"; unknown draws as floating
  bounds: Rect;
  state?: string; // "minimized" | absent
  layout: LayoutNode | null;
  blocks: ViewBlock[] | null;
}

export interface ViewWindow {
  window_id: string | null;
  label?: string;
  focused_block_id?: string | null;
  zoomed_block_id?: string | null;
  tiled_zoomed_block_id?: string | null;
  layers: ViewLayer[] | null;
}

export interface SessionView {
  revision: number;
  session_id: string | null;
  label?: string;
  active_window_id?: string | null;
  windows?: ViewWindow[] | null;
}

export interface Welcome {
  type: "welcome";
  protocol: string;
  limits: { max_message_bytes: number };
  client?: { id: string; reconnect_token: string; resumed?: boolean } | null;
  features?: string[] | null;
  api_revision?: number;
  api_server_revision?: number;
  api_min_revision?: number;
}

export interface WireError {
  code: string;
  message: string;
  status: number;
}

/** An event after unwrapping the `event` and `session_event` envelopes. */
export interface RexEvent {
  seq: number;
  type: string;
  payload: any;
  /** Set when the event arrived inside a session_event. */
  sessionId?: string;
}
