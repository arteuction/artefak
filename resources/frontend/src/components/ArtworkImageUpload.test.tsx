/** The upload of an image: what the API is asked, and when the page says that it worked. */
import { render, waitFor } from '@testing-library/react';
import { BasePlugin, type Uppy } from '@uppy/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ArtworkImageUpload from './ArtworkImageUpload';

const { post, s3 } = vi.hoisted(() => ({ post: vi.fn(), s3: {} as { uppy: any; opts: any } }));
vi.mock('@/lib/api', () => ({ api: { post } }));
vi.mock('@uppy/dashboard', () => ({ default: class extends BasePlugin<any, any, any> { id = 'Dashboard'; type = 'ui'; } }));
vi.mock('@uppy/aws-s3', () => ({
    default: class extends BasePlugin<any, any, any> {
        id = 'AwsS3';
        type = 'uploader';
        constructor(uppy: Uppy, opts: any) {
            super(uppy, opts);
            Object.assign(s3, { uppy, opts });
        }
    },
}));

const done = vi.fn();
let leave: () => void;
beforeEach(() => {
    vi.resetAllMocks();
    leave = render(<ArtworkImageUpload artworkId={7} onComplete={done} />).unmount;
});
const uploaded = () => s3.uppy.emit('upload-success', { id: 'f' }, { status: 200, body: { key: 'quarantine/7/1.png' } });

describe('ArtworkImageUpload', () => {
    it('asks for an address with the real type of the file, and uses the key of the API', async () => {
        post.mockResolvedValue({ data: { upload_url: 'https://s3/put', key: 'quarantine/7/1.png' } });
        expect(await s3.opts.signRequest({ method: 'PUT', key: 'my photo.png', contentType: 'image/png' })).toEqual({ url: 'https://s3/put', key: 'quarantine/7/1.png' });
        expect(post).toHaveBeenCalledWith('/artworks/7/images/presign', { filename: 'my photo.png', content_type: 'image/png' });
    });

    it('confirms that key, and only then reports success', async () => {
        post.mockResolvedValue({ data: {} });
        uploaded();
        await waitFor(() => expect(done).toHaveBeenCalledWith('quarantine/7/1.png'));
        expect(post).toHaveBeenCalledWith('/artworks/7/images/confirm', { key: 'quarantine/7/1.png' });
    });

    it('confirms an upload that ends after the artist left the page', async () => {
        post.mockResolvedValue({ data: {} });
        leave();
        uploaded();
        await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    });

    it('does not report success when the confirmation fails', async () => {
        post.mockRejectedValue(new Error('Network Error'));
        uploaded();
        await waitFor(() => expect(s3.uppy.getState().info).toEqual([expect.objectContaining({ type: 'error' })]));
        expect(done).not.toHaveBeenCalled();
    });
});
