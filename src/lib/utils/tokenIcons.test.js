import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

const MEOW = 'd4f0192622b440afc09711aa0545eacd04d78ad3f8a063523f451e10d3d0e6ef';
const ICON = 'https://ergexplorer.com/images/tokens/meow.png';
let utils;

describe('getImageUrl', () => {
	beforeEach(async () => {
		vi.resetModules();
		vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
		vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ items: [{ id: MEOW, iconurl: ICON }] }))));
		utils = await import('$lib/utils/utils.js');
	});
	afterEach(() => vi.unstubAllGlobals());

	it("shows the token's icon, else its own image, else the placeholder", async () => {
		await utils.loadTokenIcons();
		expect(utils.getImageUrl({ tokenId: MEOW, imageLink: 'https://example.com/own.png' })).toBe(ICON);
		expect(utils.getImageUrl({ tokenId: 'aa', imageLink: 'https://example.com/own.png' })).toBe('https://example.com/own.png');
		expect(utils.getImageUrl({ tokenId: 'aa' })).toBe('/default/token.png');
	});

	it('loads the icons once, and again only after a failure', async () => {
		fetch.mockImplementationOnce(async () => new Response('', { status: 502 }));
		vi.spyOn(console, 'error').mockImplementation(() => {});
		await utils.loadTokenIcons();
		expect(utils.getImageUrl({ tokenId: MEOW })).toBe('/default/token.png');
		await Promise.all([utils.loadTokenIcons(), utils.loadTokenIcons()]);
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(utils.getImageUrl({ tokenId: MEOW })).toBe(ICON);
	});
});
