import { Component, type ReactNode } from 'react';
import { Button } from '@/components/ui';

/**
 * Around pages that are downloaded only when they are opened. After a release the old file is gone, and
 * without a connection it does not come. Then the rest of the website stays, with a way out.
 */
export default class LoadBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
    state = { failed: false };
    static getDerivedStateFromError() { return { failed: true }; }
    render() {
        if (!this.state.failed) return this.props.children;
        return (
            <div role="alert" className="py-16 text-center text-[var(--color-text-muted)]">
                <p className="mb-4">This page could not be loaded. There may be a new version of the website.</p>
                <Button onClick={() => window.location.reload()}>Load it again</Button>
            </div>
        );
    }
}
