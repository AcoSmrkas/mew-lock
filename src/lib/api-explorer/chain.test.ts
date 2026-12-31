import { afterEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';
import {
	chainFetch,
	CHAIN_URL,
	EXPLORER_URL,
	fallbackUrl,
	fallbackUrls,
	SIGMASPACE_NODE,
	SIGMASPACE_TIMEOUT
} from './chain';

const PATH = '/api/v1/networkState';

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

function stubFetch(answer: (url: string) => Response | Promise<Response>) {
	const calls: string[] = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url: string) => {
			calls.push(url);
			return answer(url);
		})
	);
	return calls;
}

describe('fallbackUrl', () => {
	it('maps explorer reads to api.ergoplatform.com and node reads to public nodes', () => {
		expect(fallbackUrl(`${EXPLORER_URL}${PATH}`)).toBe(`https://api.ergoplatform.com${PATH}`);
		expect(fallbackUrls(`${CHAIN_URL}/info`)).toEqual([
			'https://node.ergopool.io/info',
			`${SIGMASPACE_NODE}/info`
		]);
	});

	it('leaves every other URL alone', () => {
		expect(fallbackUrl(`https://socket.ergexplorer.com${PATH}`)).toBeNull();
		expect(fallbackUrls(`https://socket.ergexplorer.com${PATH}`)).toEqual([]);
	});
});

describe('chainFetch', () => {
	it('uses the gateway answer when there is one, including a 404', async () => {
		const calls = stubFetch(() => new Response('{}', { status: 404 }));

		expect((await chainFetch(`${EXPLORER_URL}${PATH}`)).status).toBe(404);
		expect(calls).toEqual([`${EXPLORER_URL}${PATH}`]);
	});

	it('falls back when the gateway is unreachable, fails or rate limits', async () => {
		for (const gateway of [() => Promise.reject(new TypeError('offline')), 503, 429]) {
			const calls = stubFetch((url) => {
				if (url.startsWith('https://api.ergoplatform.com')) return new Response('{}');
				return typeof gateway === 'number' ? new Response('', { status: gateway }) : gateway();
			});

			expect((await chainFetch(`${EXPLORER_URL}${PATH}`)).status).toBe(200);
			expect(calls).toEqual([`${EXPLORER_URL}${PATH}`, `https://api.ergoplatform.com${PATH}`]);
		}
	});
});

describe('node fallbacks', () => {
	it('tries each public node in order', async () => {
		const calls = stubFetch((url) => {
			if (url.startsWith(SIGMASPACE_NODE)) return new Response('{}');
			if (url.startsWith('https://node.ergopool.io')) return Promise.reject(new TypeError('offline'));
			return new Response('', { status: 502 });
		});

		expect((await chainFetch(`${CHAIN_URL}/info`)).status).toBe(200);
		expect(calls).toEqual([
			`${CHAIN_URL}/info`,
			'https://node.ergopool.io/info',
			`${SIGMASPACE_NODE}/info`
		]);
	});

	it('stops at the first public node that answers', async () => {
		const calls = stubFetch((url) =>
			url.startsWith(CHAIN_URL) ? new Response('', { status: 503 }) : new Response('{}')
		);

		expect((await chainFetch(`${CHAIN_URL}/info`)).status).toBe(200);
		expect(calls).toEqual([`${CHAIN_URL}/info`, 'https://node.ergopool.io/info']);
	});

	it('returns the last answer when every source fails', async () => {
		stubFetch(() => new Response('', { status: 503 }));

		expect((await chainFetch(`${CHAIN_URL}/info`)).status).toBe(503);
	});

	it('gives up on a sigmaspace that never answers, and sets no limit on the others', async () => {
		const timeout = AbortSignal.timeout.bind(AbortSignal);
		const limit = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(10));
		const limited: string[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn((url: string, init?: RequestInit) => {
				if (init?.signal) limited.push(url);
				if (!url.startsWith(SIGMASPACE_NODE))
					return Promise.resolve(new Response('', { status: 503 }));
				return new Promise((_, reject) =>
					init?.signal?.addEventListener('abort', () => reject(init.signal!.reason))
				);
			})
		);

		await expect(chainFetch(`${CHAIN_URL}/info`)).rejects.toMatchObject({ name: 'TimeoutError' });
		await chainFetch(`${EXPLORER_URL}${PATH}`);

		expect(limited).toEqual([`${SIGMASPACE_NODE}/info`]);
		expect(limit.mock.calls).toEqual([[SIGMASPACE_TIMEOUT]]);
	});

	it("keeps the caller's own signal", async () => {
		const signals: unknown[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn(async (_url: string, init?: RequestInit) => {
				signals.push(init?.signal);
				return new Response('', { status: 503 });
			})
		);
		const { signal } = new AbortController();

		await chainFetch(`${CHAIN_URL}/info`, { signal });

		expect(signals).toEqual([signal, signal, signal]);
	});
});

describe('axios fallback', () => {
	it('walks the node fallbacks in order, with a time limit on sigmaspace only', async () => {
		const urls: string[] = [];
		const limits: number[] = [];
		vi.spyOn(axios.defaults, 'adapter', 'get').mockReturnValue(async (config) => {
			urls.push(config.url!);
			limits.push(config.timeout ?? 0);
			if (!config.url!.startsWith(SIGMASPACE_NODE)) {
				throw new axios.AxiosError('down', 'ERR', config, null, {
					status: 503,
					statusText: '',
					headers: {},
					config,
					data: ''
				});
			}
			return { status: 200, statusText: 'OK', headers: {}, config, data: { fullHeight: 1 } };
		});

		expect((await axios.get(`${CHAIN_URL}/info`)).data.fullHeight).toBe(1);
		expect(urls).toEqual([
			`${CHAIN_URL}/info`,
			'https://node.ergopool.io/info',
			`${SIGMASPACE_NODE}/info`
		]);
		expect(limits).toEqual([0, 0, SIGMASPACE_TIMEOUT]);
	});

	it('retries a failed gateway read against the fallback once', async () => {
		const urls: string[] = [];
		vi.spyOn(axios.defaults, 'adapter', 'get').mockReturnValue(async (config) => {
			urls.push(config.url!);
			if (config.url!.startsWith(EXPLORER_URL)) {
				throw new axios.AxiosError('down', 'ERR', config, null, {
					status: 502,
					statusText: '',
					headers: {},
					config,
					data: ''
				});
			}
			return { status: 200, statusText: 'OK', headers: {}, config, data: { height: 1 } };
		});

		expect((await axios.get(`${EXPLORER_URL}${PATH}`)).data.height).toBe(1);
		expect(urls).toEqual([`${EXPLORER_URL}${PATH}`, `https://api.ergoplatform.com${PATH}`]);
	});
});
