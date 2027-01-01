import { useEffect } from 'react';

/** What search engines read about a public page. */
interface PublicPage {
    /** The one address of the page. Others, such as one with the number instead of the name, show the same. */
    path: string;
    description?: string | null;
}

/** Adds an element to the head and takes it away with the page. */
function inHead(tag: 'link' | 'meta', attributes: Record<string, string>): () => void {
    const element = document.createElement(tag);
    for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
    document.head.appendChild(element);
    return () => element.remove();
}

export function useDocTitle(title: string | null | undefined, page?: PublicPage | null): void {
    useEffect(() => {
        if (!title) return;
        const prev = document.title;
        document.title = `${title} — ARTeuCtion`;
        return () => { document.title = prev; };
    }, [title]);

    const { path, description } = page ?? {};
    useEffect(() => (path ? inHead('link', { rel: 'canonical', href: new URL(path, window.location.origin).href }) : undefined), [path]);
    useEffect(() => {
        const text = description?.replace(/\s+/g, ' ').trim().slice(0, 200);
        return text ? inHead('meta', { name: 'description', content: text }) : undefined;
    }, [description]);
}
