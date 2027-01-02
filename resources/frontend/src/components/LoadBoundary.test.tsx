import { lazy, Suspense } from 'react';
import { render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import LoadBoundary from './LoadBoundary';

afterEach(() => { vi.restoreAllMocks(); });

it('a page that cannot be downloaded leaves the rest of the website', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const Gone = lazy(() => Promise.reject(new Error('Failed to fetch dynamically imported module')));
    render(<><p>Menu</p><LoadBoundary><Suspense fallback={null}><Gone /></Suspense></LoadBoundary></>);
    expect(await screen.findByRole('button', { name: 'Load it again' })).toBeInTheDocument();
    expect(screen.getByText('Menu')).toBeInTheDocument();
});
