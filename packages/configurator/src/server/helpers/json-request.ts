import http from 'node:http';

/** The server answered with an error. */
export class HttpError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

/** No complete answer: the server is down, restarted while answering, or took too long. */
export class ConnectionError extends Error {}

const getErrorText = (body: any): string | undefined => body?.error?.message ?? body?.message;

/**
 * Sends a request and returns the parsed JSON answer.
 *
 * Uses node:http because fetch gives up when the response headers take longer than five minutes,
 * and Moonraker only answers once an update has finished.
 */
export const requestJson = (server: string, method: 'GET' | 'POST', url: string, timeoutMs: number): Promise<any> =>
	new Promise((resolve, reject) => {
		const fail = (e: Error) => reject(new ConnectionError(`${server} did not answer: ${e.message}`));
		const request = http.request(
			url,
			{ method, agent: false, signal: AbortSignal.timeout(timeoutMs), headers: { Accept: 'application/json' } },
			(response) => {
				const chunks: Buffer[] = [];
				response.on('data', (chunk) => chunks.push(chunk));
				response.on('error', fail);
				response.on('end', () => {
					const status = response.statusCode ?? 0;
					let body: unknown;
					try {
						body = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
					} catch (e) {
						body = undefined;
					}
					if (status >= 200 && status < 300 && body !== undefined) {
						resolve(body);
					} else {
						reject(new HttpError(status, getErrorText(body) ?? `HTTP ${status}`));
					}
				});
			},
		);
		request.on('error', fail);
		request.end();
	});
