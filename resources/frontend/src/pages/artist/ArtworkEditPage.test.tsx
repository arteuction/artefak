/**
 * Integration tests for ArtworkEditPage.
 *
 * HTTP mocked via vi.mock('@/lib/api'). ArtworkImageUpload mocked to avoid
 * file-upload complexity. Tests cover: loading spinner, not-found, form
 * pre-populated from API, save changes (PATCH), success/error messages,
 * submit-for-review flow (confirm dialog, confirm button, error), readonly
 * state for non-draft artworks, breadcrumb.
 */

import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthContext } from '@/context/AuthContext';
import ArtworkEditPage from './ArtworkEditPage';

// ── Fakes ─────────────────────────────────────────────────────────────────────

const { mockGet, mockPost, mockPatch } = vi.hoisted(() => ({
    mockGet:   vi.fn(),
    mockPost:  vi.fn(),
    mockPatch: vi.fn(),
}));

vi.mock('@/lib/api', async (importOriginal) => {
    const mod = await importOriginal<typeof import('@/lib/api')>();
    return { ...mod, api: { get: mockGet, post: mockPost, patch: mockPatch } };
});

vi.mock('@/components/ArtworkImageUpload', () => ({
    default: ({ onComplete }: { onComplete: () => void }) => <button data-testid="image-upload-mock" onClick={onComplete}>upload</button>,
}));

// ── Wrapper ───────────────────────────────────────────────────────────────────

function makeQueryClient() {
    return new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
}

const ANA = { id: 1, name: 'Ana', email: 'a@test.com', role: 'artist' };
const refused = (status: number, message: string) => Object.assign(new Error('x'), { isAxiosError: true, response: { status, data: { message } } });

function Wrapper({ slug = 'test-work', user = ANA, children }: { slug?: string; user?: object | null; children: React.ReactNode }) {
    return (
        <MemoryRouter initialEntries={[`/dashboard/artworks/${slug}/edit`]}>
            <QueryClientProvider client={makeQueryClient()}>
                <AuthContext.Provider value={{ user: user as never, loading: false, refresh: async () => {} }}>
                    <Routes>
                        <Route path="/dashboard/artworks/:slug/edit" element={children} />
                    </Routes>
                </AuthContext.Provider>
            </QueryClientProvider>
        </MemoryRouter>
    );
}

function makeArtwork(overrides: Record<string, unknown> = {}) {
    return {
        id: 1,
        title: 'Изгрев над София',
        slug: 'test-work',
        status: 'draft',
        artist: { id: 1, name: 'Ana', profile_slug: null },
        image_derivatives: null,
        medium: 'painting',
        dimensions: '80 × 60 cm',
        year_created: 2024,
        description: 'Oil on canvas.',
        is_original: true,
        edition_number: null,
        edition_total: null,
        ...overrides,
    };
}

beforeEach(() => {
    vi.clearAllMocks();
});

// ── 1. Loading / not-found ────────────────────────────────────────────────────

describe('ArtworkEditPage — loading and not-found', () => {
    it('shows spinner while artwork loads', () => {
        mockGet.mockReturnValue(new Promise(() => {}));
        render(<Wrapper><ArtworkEditPage /></Wrapper>);
        expect(screen.getByRole('status')).toBeInTheDocument();
    });

    it('shows not-found message on API error', async () => {
        mockGet.mockRejectedValue(refused(404, 'Not found'));
        render(<Wrapper><ArtworkEditPage /></Wrapper>);
        await waitFor(() => expect(screen.getByText(/artwork not found/i)).toBeInTheDocument());
    });
});

// ── 2. Form pre-population ────────────────────────────────────────────────────

describe('ArtworkEditPage — form pre-population', () => {
    it('renders the artwork title as heading', async () => {
        mockGet.mockResolvedValue({ data: makeArtwork() });
        render(<Wrapper><ArtworkEditPage /></Wrapper>);
        await waitFor(() => expect(screen.getByRole('heading', { name: 'Изгрев над София' })).toBeInTheDocument());
    });

    it('renders Draft status badge', async () => {
        mockGet.mockResolvedValue({ data: makeArtwork() });
        render(<Wrapper><ArtworkEditPage /></Wrapper>);
        await waitFor(() => screen.getByRole('heading', { name: 'Изгрев над София' }));
        expect(screen.getByText('Draft')).toBeInTheDocument();
    });

    it('breadcrumb links to /dashboard', async () => {
        mockGet.mockResolvedValue({ data: makeArtwork() });
        render(<Wrapper><ArtworkEditPage /></Wrapper>);
        await waitFor(() => screen.getByRole('heading', { name: 'Изгрев над София' }));
        expect(screen.getByRole('link', { name: /dashboard/i })).toHaveAttribute('href', '/dashboard');
    });

    it('shows image upload section for draft artworks', async () => {
        mockGet.mockResolvedValue({ data: makeArtwork() });
        render(<Wrapper><ArtworkEditPage /></Wrapper>);
        await waitFor(() => screen.getByRole('heading', { name: 'Изгрев над София' }));
        expect(screen.getByTestId('image-upload-mock')).toBeInTheDocument();
    });

    it('shows the new image as soon as it was checked', async () => {
        vi.stubEnv('VITE_STORAGE_URL', 'https://cdn.test');
        mockGet.mockResolvedValueOnce({ data: makeArtwork({ status: 'draft', title: 'Boat', image_derivatives: null }) })
            .mockResolvedValue({ data: makeArtwork({ status: 'draft', title: 'Boat', image_derivatives: { thumb: 'a/thumb.webp' } }) });
        render(<Wrapper><ArtworkEditPage /></Wrapper>);
        fireEvent.click(await screen.findByTestId('image-upload-mock'));
        expect(await screen.findByRole('img', { name: 'Boat' })).toHaveAttribute('src', 'https://cdn.test/a/thumb.webp');
        expect(screen.getByText('Image uploaded successfully.')).toBeInTheDocument();
        vi.unstubAllEnvs();
    });

    it('a listed work can be changed too, also its image', async () => {
        mockGet.mockResolvedValue({ data: makeArtwork({ status: 'listed' }) });
        render(<Wrapper><ArtworkEditPage /></Wrapper>);
        expect(await screen.findByTestId('image-upload-mock')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled();
        expect(screen.queryByText(/cannot be edited/)).not.toBeInTheDocument();
    });

    it('is only for the artist', async () => {
        mockGet.mockResolvedValue({ data: makeArtwork({ status: 'listed', artist: { id: 2, name: 'Bo', profile_slug: null } }) });
        const { unmount } = render(<Wrapper><ArtworkEditPage /></Wrapper>);
        expect(await screen.findByText(/Only the artist can edit this work/)).toBeInTheDocument();
        expect(screen.queryByRole('button')).not.toBeInTheDocument();
        unmount();
        mockGet.mockClear();
        render(<Wrapper user={null}><ArtworkEditPage /></Wrapper>);
        expect(screen.getByRole('link', { name: 'Sign in' })).toBeInTheDocument();
        expect(mockGet).not.toHaveBeenCalled();
    });
});

// ── 3. Save changes ───────────────────────────────────────────────────────────

describe('ArtworkEditPage — save changes', () => {
    it('shows Saved message after successful PATCH', async () => {
        mockGet.mockResolvedValue({ data: makeArtwork() });
        mockPatch.mockResolvedValue({ data: makeArtwork({ title: 'Updated' }) });
        render(<Wrapper><ArtworkEditPage /></Wrapper>);
        await waitFor(() => screen.getByRole('heading', { name: 'Изгрев над София' }));

        fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
        await waitFor(() => expect(screen.getByText(/^saved\.$/i)).toBeInTheDocument());
    });

    it('shows error message when save fails', async () => {
        mockGet.mockResolvedValue({ data: makeArtwork() });
        mockPatch.mockRejectedValue(new Error('Server error'));
        render(<Wrapper><ArtworkEditPage /></Wrapper>);
        await waitFor(() => screen.getByRole('heading', { name: 'Изгрев над София' }));

        fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
        await waitFor(() => expect(screen.getByText(/failed to save/i)).toBeInTheDocument());
    });

    it('Save changes button is disabled while in-flight', async () => {
        mockGet.mockResolvedValue({ data: makeArtwork() });
        mockPatch.mockReturnValue(new Promise(() => {}));
        render(<Wrapper><ArtworkEditPage /></Wrapper>);
        await waitFor(() => screen.getByRole('heading', { name: 'Изгрев над София' }));

        fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
        await waitFor(() => expect(screen.getByRole('button', { name: /save changes/i })).toBeDisabled());
    });
});

// ── 4. Steps of the work ──────────────────────────────────────────────────────

describe('ArtworkEditPage — on and off the website', () => {
    const open = async (fields: object, user: object = ANA) => {
        mockGet.mockResolvedValue({ data: makeArtwork({ title: 'Sea', ...fields }) });
        render(<Wrapper user={user}><ArtworkEditPage /></Wrapper>);
        await screen.findByRole('heading', { name: 'Sea' });
    };
    const ask = (label: string) => {
        fireEvent.click(screen.getByRole('button', { name: `${label}: Sea` }));
        return screen.getByRole('form', { name: `${label}: Sea` });
    };
    const agree = (label: string) => fireEvent.click(within(screen.getByRole('form', { name: `${label}: Sea` })).getByRole('button', { name: label }));
    const steps = () => ['Publish', 'Take off the website', 'Put back as a draft'].filter((label) => screen.queryByRole('button', { name: `${label}: Sea` }));

    it('publishes a draft after a question, and asks for a picture without forcing it', async () => {
        mockPost.mockResolvedValue({ data: {} });
        await open({});
        expect(steps()).toEqual(['Publish']);
        expect(ask('Publish')).toHaveTextContent(/no picture yet.*Everybody sees the work at once/);
        expect(mockPost).not.toHaveBeenCalled();
        mockGet.mockResolvedValue({ data: makeArtwork({ title: 'Sea', status: 'listed' }) });
        agree('Publish');
        expect(await screen.findByText('Listed')).toBeInTheDocument();
        expect(mockPost.mock.calls).toEqual([['/artworks/test-work/submit', undefined]]);
        expect(screen.getByRole('link', { name: /view public page/i })).toHaveAttribute('href', '/artworks/test-work');
    });

    it('does not ask for a picture that is there', async () => {
        await open({ image_derivatives: { thumb: 'a.webp' } });
        expect(ask('Publish')).not.toHaveTextContent(/picture/);
    });

    it('takes a work off the website and puts it back as a draft', async () => {
        mockPost.mockResolvedValue({ data: {} });
        await open({ status: 'listed' });
        expect(steps()).toEqual(['Take off the website']);
        ask('Take off the website');
        mockGet.mockResolvedValue({ data: makeArtwork({ title: 'Sea', status: 'archived' }) });
        agree('Take off the website');
        expect(await screen.findByText(/This work is not on the website/)).toBeInTheDocument();
        expect(steps()).toEqual(['Put back as a draft']);
        expect(screen.queryByRole('link', { name: /view public page/i })).not.toBeInTheDocument();
        ask('Put back as a draft');
        mockGet.mockResolvedValue({ data: makeArtwork({ title: 'Sea' }) });
        agree('Put back as a draft');
        expect(await screen.findByText('Draft')).toBeInTheDocument();
        expect(mockPost.mock.calls).toEqual([['/artworks/test-work/archive', undefined], ['/artworks/test-work/restore', undefined]]);
    });

    it('our staff gives a reason', async () => {
        mockPost.mockResolvedValue({ data: {} });
        await open({ status: 'listed' }, { ...ANA, id: 9, role: 'admin' });
        ask('Take off the website');
        fireEvent.change(screen.getByLabelText('The reason'), { target: { value: 'Not their own work' } });
        agree('Take off the website');
        await waitFor(() => expect(mockPost).toHaveBeenCalledWith('/artworks/test-work/archive', { reason: 'Not their own work' }));
    });

    it('shows why the server refuses, and keeps what was typed', async () => {
        await open({ status: 'listed' });
        mockPost.mockRejectedValue(refused(422, 'The work is for sale. Take it back first.'));
        ask('Take off the website'); agree('Take off the website');
        expect(await screen.findByText('The work is for sale. Take it back first.')).toBeInTheDocument();
        mockPatch.mockRejectedValue(refused(422, 'The text and the picture cannot change while the work is for sale.'));
        fireEvent.change(screen.getByLabelText(/^Title/), { target: { value: 'Sea 2' } });
        fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
        expect(await screen.findByText('The text and the picture cannot change while the work is for sale.')).toBeInTheDocument();
        expect(screen.getByLabelText(/^Title/)).toHaveValue('Sea 2');
    });
});
