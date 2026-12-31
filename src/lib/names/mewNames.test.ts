import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import {
	groupNames,
	isName,
	loadNames,
	nameLabel,
	recipientLookup,
	recipientToSign,
	resolveName,
	walletAddressProblem
} from './mewNames';

const ACO = '9hpu8DGHQSE4Myea9DkimHpWBvBu8AMwLBSuNcuS4HNBE2TAQno';
const OTHER = '9hMRoSfXZJs83S2hLqxZZ8ivw1L8FFgSk7RJB7eq2qXyxU2paED';
const TESTNET = '3WvsT2Gm4EpsM9Pg18PdY6XyhNNMqXDsvJTbbf6ihLvAmSb7u5RN';

const record = (name: string, address = ACO, controller = address, status = 'active') => ({
	name,
	address,
	controller,
	status
});

const answer = (status: number, body: unknown) => ({
	ok: status < 400,
	status,
	json: async () => body
});
const fetchMock = vi.fn();

beforeEach(() => {
	fetchMock.mockReset();
	vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe('isName', () => {
	it('knows a name from an address', () => {
		expect(['aco.erg', ' ACO.ergo ', '🐱.erg', '🐱\uFE0F.erg'].every(isName)).toBe(true);
		expect(['', ACO, 'aco', '.erg', 'aco.eth', 'a b.erg'].some(isName)).toBe(false);
	});

	it('takes nothing that could be markup', () => {
		expect(['<img/src=x>.erg', 'a"b.erg', 'a&b.erg'].some(isName)).toBe(false);
	});
});

describe('groupNames', () => {
	it('puts the shortest name first, then goes by the alphabet', () => {
		const names = groupNames([record('zed.erg'), record('aco.ergo'), record('aco.erg')]);
		expect(names.get(ACO)).toEqual(['aco.erg', 'zed.erg', 'aco.ergo']);
	});

	it("leaves out names someone else pointed here, and names that don't resolve", () => {
		const names = groupNames([
			record('scam.erg', ACO, OTHER),
			record('old.erg', ACO, ACO, 'expired'),
			record('bad.erg', ACO, ACO, 'invalid')
		]);
		expect(names.size).toBe(0);
	});
});

describe('nameLabel', () => {
	const names = new Map([[ACO, ['aco.erg', 'aco.ergo']]]);

	it('shows the name with the start of the address', () => {
		expect(nameLabel(names, ACO, '9hpu...TAQno')).toBe('aco.erg (9hpu)');
	});

	it('keeps the short address without a name', () => {
		expect(nameLabel(names, OTHER, '9hMR...paED')).toBe('9hMR...paED');
		expect(nameLabel(names, undefined, 'N/A')).toBe('N/A');
	});

	it('cuts a long name but keeps its ending', () => {
		const long = new Map([[ACO, [`${'a'.repeat(63)}.ergo`]]]);
		expect(nameLabel(long, ACO, '')).toBe(`${'a'.repeat(16)}….ergo (9hpu)`);
	});
});

describe('loadNames', () => {
	it('reads every page', async () => {
		fetchMock
			.mockResolvedValueOnce(answer(200, { total: 2, names: [record('aco.erg')] }))
			.mockResolvedValueOnce(answer(200, { total: 2, names: [record('hq.erg', OTHER)] }));
		const names = await loadNames();
		expect(names.get(ACO)).toEqual(['aco.erg']);
		expect(names.get(OTHER)).toEqual(['hq.erg']);
		expect(fetchMock.mock.calls[1][0]).toContain('offset=1');
	});

	it('fails when the service does', async () => {
		fetchMock.mockResolvedValue(answer(502, { error: 'stale' }));
		await expect(loadNames()).rejects.toThrow();
	});
});

describe('walletAddressProblem', () => {
	it('takes mainnet wallet addresses only', () => {
		expect(walletAddressProblem(` ${ACO} `)).toBeNull();
		expect(walletAddressProblem(`${ACO.slice(0, -1)}X`)).toMatch(/valid/);
		expect(walletAddressProblem(TESTNET)).toMatch(/testnet/);
		expect(walletAddressProblem('')).toMatch(/Enter/);
	});
});

describe('resolveName', () => {
	it('gives the address', async () => {
		fetchMock.mockResolvedValue(answer(200, { address: ACO }));
		expect(await resolveName(' ACO.erg ')).toBe(ACO);
		expect(fetchMock.mock.calls[0][0]).toContain('resolve?name=aco.erg');
	});

	it.each([
		[404, { status: 'not_registered' }, /isn't registered/],
		[404, { status: 'expired' }, /has expired/],
		[404, { status: 'invalid' }, /can't be used/],
		[400, { status: 'invalid_name' }, /isn't a valid name/],
		[502, { error: 'stale' }, /Couldn't check/]
	])('explains a %i %o', async (status, body, message) => {
		fetchMock.mockResolvedValue(answer(status, body));
		await expect(resolveName('aco.erg')).rejects.toThrow(message);
	});

	it('explains a failed request', async () => {
		fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
		await expect(resolveName('aco.erg')).rejects.toThrow(/Couldn't check aco\.erg/);
	});

	it('refuses an answer that is not a wallet address', async () => {
		fetchMock.mockResolvedValue(answer(200, { address: TESTNET }));
		await expect(resolveName('aco.erg')).rejects.toThrow(/can't be used/);
	});
});

describe('recipientLookup', () => {
	it('takes an address without asking anyone', () => {
		const lookup = recipientLookup();
		lookup.set(` ${ACO} `);
		expect(get(lookup)).toEqual({ state: 'ready', address: ACO, name: null });
		lookup.set('');
		expect(get(lookup)).toEqual({ state: 'empty' });
		lookup.set('9abc');
		expect(get(lookup).state).toBe('error');
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('is not ready while a name is looked up', async () => {
		vi.useFakeTimers();
		fetchMock.mockResolvedValue(answer(200, { address: ACO }));
		const lookup = recipientLookup();
		lookup.set('aco.erg');
		expect(get(lookup)).toEqual({ state: 'looking', name: 'aco.erg' });
		await vi.advanceTimersByTimeAsync(300);
		expect(get(lookup)).toEqual({ state: 'ready', address: ACO, name: 'aco.erg' });
	});

	it('drops the answer for a text that was replaced', async () => {
		vi.useFakeTimers();
		let late: (value: unknown) => void = () => {};
		fetchMock
			.mockReturnValueOnce(new Promise((resolve) => (late = resolve)))
			.mockResolvedValueOnce(answer(200, { address: OTHER }));
		const lookup = recipientLookup();
		lookup.set('aco.erg');
		await vi.advanceTimersByTimeAsync(300);
		lookup.set('hq.erg');
		expect(get(lookup).state).toBe('looking');
		await vi.advanceTimersByTimeAsync(300);
		late(answer(200, { address: ACO }));
		await vi.advanceTimersByTimeAsync(0);
		expect(get(lookup)).toEqual({ state: 'ready', address: OTHER, name: 'hq.erg' });
	});

	it("applies the page's own rule to addresses", () => {
		const lookup = recipientLookup(() => 'Not this one.');
		lookup.set(ACO);
		expect(get(lookup)).toEqual({ state: 'error', message: 'Not this one.' });
	});
});

describe('recipientToSign', () => {
	const shown = { state: 'ready', address: ACO, name: 'aco.erg' } as const;

	it('uses an address as typed', async () => {
		expect(await recipientToSign({ state: 'ready', address: ACO, name: null })).toBe(ACO);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('asks again for a name', async () => {
		fetchMock.mockResolvedValue(answer(200, { address: ACO }));
		expect(await recipientToSign(shown)).toBe(ACO);
		expect(fetchMock).toHaveBeenCalledOnce();
	});

	it('refuses a name that moved', async () => {
		fetchMock.mockResolvedValue(answer(200, { address: OTHER }));
		await expect(recipientToSign(shown)).rejects.toThrow(/now points to another address/);
	});

	it("refuses a name it can't check, and anything not ready", async () => {
		fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
		await expect(recipientToSign(shown)).rejects.toThrow(/Couldn't check/);
		await expect(recipientToSign({ state: 'looking', name: 'aco.erg' })).rejects.toThrow();
		await expect(recipientToSign({ state: 'error', message: 'No.' })).rejects.toThrow('No.');
	});
});
