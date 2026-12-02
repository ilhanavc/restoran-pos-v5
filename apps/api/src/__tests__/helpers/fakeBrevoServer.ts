import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * ADR-056 PR-2 — a local stand-in for `api.brevo.com` (127.0.0.1, random port).
 * Tests never touch the real network. Each request is answered by the next entry
 * of a script; the last entry repeats.
 */

export type FakeBrevoAnswer =
  | { readonly status: number; readonly body?: string }
  /** Never answers: the client's AbortSignal (10 s timeout) must end the request. */
  | { readonly hang: true }
  /** Sends the status line + headers, then never finishes the body. */
  | { readonly status: number; readonly hangBody: true };

export interface RecordedRequest {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

export interface FakeBrevoServer {
  readonly baseUrl: string;
  readonly requests: readonly RecordedRequest[];
  script(...answers: FakeBrevoAnswer[]): void;
  close(): Promise<void>;
}

export async function startFakeBrevoServer(): Promise<FakeBrevoServer> {
  const requests: RecordedRequest[] = [];
  const hanging: ServerResponse[] = [];
  let answers: FakeBrevoAnswer[] = [{ status: 201, body: '{"messageId":"<default@relay.test>"}' }];

  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const index = Math.min(requests.length, answers.length - 1);
      requests.push({
        method: request.method,
        url: request.url,
        headers: request.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      const answer = answers[index];
      if (answer === undefined || 'hang' in answer) {
        hanging.push(response);
        return;
      }
      response.writeHead(answer.status, { 'content-type': 'application/json' });
      if ('hangBody' in answer) {
        response.write('{"messageId":');
        hanging.push(response);
        return;
      }
      response.end(answer.body ?? '');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${String(port)}`,
    requests,
    script(...next) {
      answers = next;
      requests.length = 0;
    },
    async close() {
      for (const response of hanging) response.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
