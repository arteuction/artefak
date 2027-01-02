import { renderHook } from '@testing-library/react';
import { expect, it } from 'vitest';
import { useDocTitle } from './useDocTitle';

const head = () => [document.title, document.querySelector('link[rel=canonical]')?.getAttribute('href') ?? null, document.querySelector('meta[name=description]')?.getAttribute('content') ?? null];

it('tells search engines the title, the one address and a text, and takes them away with the page', () => {
    document.title = 'Before';
    const { rerender, unmount } = renderHook(({ name }: { name: string | null }) =>
        useDocTitle(name, name ? { path: `/artworks/${name}`, description: `About\n ${name} ${'x'.repeat(300)}` } : null), { initialProps: { name: null as string | null } });
    expect(head()).toEqual(['Before', null, null]);
    rerender({ name: 'sea' });
    expect(head()).toEqual(['sea — ARTeuCtion', `${window.location.origin}/artworks/sea`, expect.stringMatching(/^About sea x+$/)]);
    expect(head()[2]).toHaveLength(200);
    rerender({ name: 'sun' });
    expect(document.querySelectorAll('link[rel=canonical], meta[name=description]')).toHaveLength(2);
    unmount();
    expect(head()).toEqual(['Before', null, null]);
});
