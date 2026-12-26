import { z } from 'zod';
import type { ContractDef, Handlers, Transport } from './contract.js';
import type { CredentialLookup, Hello, Principal } from './principal.js';
import type { Clock, Logger } from './util.js';
import type { Storage } from './storage.js';
import type { PluginContext, ProviderPlugin, StoragePlugin, TransportManifestSchema } from './provider.js';
import type { TrackerPluginModule } from './tracker.js';
import type { PolicyPluginModule } from './policy.js';
import type { WorkspacePlugin } from './workspace.js';
import type { UsagePlugin } from './usage.js';
import type { JudgmentPlugin } from './judgment.js';
import type { MachineLinkPlugin } from './machine-link.js';

/** The slots the registry can load today. Slot names belong to core features; kinds inside a slot are open. */
export const PluginSlot = z.enum(['provider', 'storage', 'transport', 'tracker', 'policy', 'workspace', 'resource', 'usage', 'judgment', 'channel', 'secrets', 'machine-link', 'media-store']);
export type PluginSlot = z.infer<typeof PluginSlot>;

/** The `kimbiseo` field every plugin folder's package.json carries; read before the plugin is loaded. */
export const PluginPackageMetaSchema = z.object({
  slot: PluginSlot,
  apiVersion: z.string().regex(/^\d+(\.\d+){0,2}$/, 'apiVersion must look like 1 or 1.2 or 1.2.3'),
  entry: z.string().min(1),
  id: z.string().min(1).optional(),
});
export type PluginPackageMeta = z.infer<typeof PluginPackageMetaSchema>;

export interface MountableTransport extends Transport {
  mount<C extends ContractDef>(contract: C, handlers: Handlers<C>): void;
  /** The contracts mounted so far (an http entrance reads the major of each from here). */
  mounted(): readonly ContractDef[];
}

export interface RemoteTransport extends Transport {
  close(): Promise<void>;
}

/** How to start another host process that serves modules over its stdin and stdout. */
export interface ChildTarget {
  file: string;
  args: string[];
  env?: Record<string, string>;
}

export interface StreamIo {
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
}

/** Where a resident host listens, and the token every client must present first. */
export interface ListenOptions {
  /** A Windows named pipe (the path starts with two backslashes, a dot and "pipe") or a Unix socket file path. */
  endpoint: string;
  token: string;
  /** Listener: resolves a credential token that a client presents to its principal (caller-identity.md). Without it a client that presents a credential is refused. */
  credentials?: CredentialLookup;
  /** Listener: why a credential token was refused (expired, revoked, unknown), told to the client before the connection closes; null for no reason to give. */
  explainRefusal?: (token: string) => Promise<string | null>;
  /** Dialer: the credential and the declared session this client presents. */
  hello?: Hello;
  /**
   * The major version of a module's contract, or undefined for a module that is not served. The http transport puts it in the path
   * (`/api/<module>/v<major>/<op>`) and answers 404 when the path names another major; other transports ignore it.
   */
  contractMajor?(module: string): number | undefined;
  /**
   * Host names (DNS) that also name the bound address in the Host header, for an address reached through a name (a private network's
   * machine name). The request must still arrive on the bound address. Other transports ignore it.
   */
  hostNames?: string[];
  /**
   * Fixed pages that the http transport serves with GET, keyed by path (for example `/`). A page needs no token, so it must hold no data of
   * the host: it asks for the token itself and calls the API with it. Other transports ignore it.
   */
  pages?: Record<string, HttpPage>;
  /**
   * Documents the http transport shows inside a frame of a page (the stored html of a report). The document is a page of its own, served
   * with its own policy (no script, no request but embedded pictures, `sandbox` that lets a clicked link open a new tab and nothing else), so the page's policy does not reach it. Other transports ignore it.
   */
  frames?: HttpFrames;
  /**
   * Media of tasks over http (media.md section 5): the streamed upload and the signed download. The transport does the wire
   * part (headers, ranges, the signed address); what a call means is the host's. Other transports ignore it.
   */
  media?: HttpMedia;
}

export interface HttpMediaUpload {
  taskId: string;
  name: string;
  title?: string | undefined;
  capturedBy?: string | undefined;
  /** The announced size and sha256. */
  bytes: number;
  hash: string;
  /** Read once, chunk by chunk; not touched when the upload is refused on what was announced. */
  body: AsyncIterable<Uint8Array>;
}

/** The answer of an upload: the attached artifact, or a refusal with its reason code. */
export type HttpMediaUploadResult = { ok: true } & Record<string, unknown> | ({ ok: false; reason: string } & Record<string, unknown>);

/** A media artifact of a task. `key` is the store key, taken from the artifact. `gone`: it was removed; `unavailable`: its store cannot be asked. */
export type HttpMediaObject =
  | { ok: false; reason: 'not-found' }
  | { ok: false; reason: 'gone' | 'unavailable'; key: string }
  | {
      ok: true;
      key: string;
      mime: string;
      bytes: number;
      /** The store can read a part of an object. */
      ranges: boolean;
      /** `range` is inclusive. */
      open(range?: { start: number; end: number }): Promise<AsyncIterable<Uint8Array>>;
    };

export interface HttpMedia {
  upload(req: HttpMediaUpload, principal: Principal): Promise<HttpMediaUploadResult>;
  object(taskId: string, artifactId: string): Promise<HttpMediaObject>;
}

/** A frame document whose links may open a new tab. Only for html in which every link carries `rel="noopener"`: a site opened with an opener could move the tab of the page. */
export interface HttpFrameDocument {
  html: string;
  opensLinks: true;
}

/** Where the http transport reads a frame document. `key` is what the page asked a ticket for; null says there is no such document (or it is not for a frame). */
export interface HttpFrames {
  read(key: string): Promise<string | HttpFrameDocument | null>;
}

/** One page of the http entrance. `body` is called for each request with a fresh nonce for the inline script and style (the page puts it in the nonce attribute). */
export interface HttpPage {
  contentType: string;
  body(ctx: { nonce: string; contractMajor(module: string): number | undefined }): string;
}

export interface ListeningServer {
  endpoint: string;
  close(): Promise<void>;
}

/** What a transport plugin gives the host. Which parts exist is told by the manifest. */
export interface TransportKit {
  /** Same-process calls. */
  local?(opts?: { validateResponses?: boolean }): MountableTransport;
  /** Starts a child host and talks to it. */
  connect?(target: ChildTarget): Promise<RemoteTransport>;
  /** Serves `local` to the other end of `io` until the input closes. */
  serve?(io: StreamIo, local: Transport): Promise<void>;
  /** The resident entrance: listens on a local endpoint and serves `local` to clients that present the token. */
  listen?(o: ListenOptions, local: Transport): Promise<ListeningServer>;
  /** Connects to a resident entrance. */
  dial?(o: ListenOptions, opts?: { timeoutMs?: number }): Promise<RemoteTransport>;
  /** A fresh endpoint and token for the conformance suite, which listens on it and dials it. Required when the kit has `listen` and `dial`. */
  conformanceEndpoint?(): ListenOptions;
}

export interface TransportPlugin {
  manifest: z.infer<typeof TransportManifestSchema>;
  create(ctx: PluginContext): Promise<TransportKit> | TransportKit;
}

export type AnyPlugin = ProviderPlugin | StoragePlugin | TransportPlugin | TrackerPluginModule | PolicyPluginModule | WorkspacePlugin | UsagePlugin | JudgmentPlugin | MachineLinkPlugin;

/** What a module package exports (`module`) so the host can load it by name. */
export interface ModulePlugin<C extends ContractDef = ContractDef> {
  contract: C;
  create(ctx: ModuleContext): Promise<{ handlers: Handlers<C> }> | { handlers: Handlers<C> };
}

export interface ModuleContext {
  /** Storage handle limited to this module's namespace. */
  storage: Storage;
  /** Calls other modules through their contracts, whatever the transport. */
  call(module: string, op: string, req: unknown): Promise<unknown>;
  clock: Clock;
  logger: Logger;
  options: Record<string, unknown>;
}
