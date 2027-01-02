import { api } from '@/lib/api';

/** Asks for the file of a book that the user has, and opens it. The address works only for a few minutes. */
export async function downloadBook(id: number, title: string): Promise<void> {
    const { data } = await api.get<{ url: string }>(`/my-books/${id}/download-url`);
    const link = document.createElement('a');
    link.href = data.url;
    link.download = title;
    link.click();
}
