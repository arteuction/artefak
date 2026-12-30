/** The upload of an image: what the API is asked, and when the page says that it worked. */
import { act, render, screen, waitFor } from '@testing-library/react';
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
    s3.uppy.addFile({ name: 'my photo.png', type: 'image/png', data: new File(['12345'], 'my photo.png', { type: 'image/png' }) });
    // What the real plugin does: an address from the API, then the upload.
    s3.uppy.addUploader(async ([id]: string[]) => {
        const { key } = await s3.opts.signRequest({ method: 'PUT', key: 'my photo.png', contentType: 'image/png' });
        s3.uppy.emit('upload-success', s3.uppy.getFile(id), { status: 200, body: { key } });
    });
});
const KEY = 'quarantine/7/0b0e7a52';
const api = (confirm: () => unknown) => post.mockImplementation(async (url: string) =>
    url.endsWith('/presign') ? { data: { upload_url: 'https://s3/put', key: KEY } } : confirm());

describe('ArtworkImageUpload', () => {
    it('asks for an address with the real type and size, and reports success only after the check', async () => {
        let checked = (_: unknown) => {};
        api(() => new Promise((answer) => { checked = answer; }));
        const upload = s3.uppy.upload();
        await waitFor(() => expect(post).toHaveBeenLastCalledWith('/artworks/7/images/confirm', { key: KEY }));
        expect(post).toHaveBeenCalledWith('/artworks/7/images/presign', { content_type: 'image/png', size_bytes: 5 });
        expect(s3.uppy.getFiles()[0].progress.postprocess.message).toBe('Checking the image…');
        expect(done).not.toHaveBeenCalled();

        checked({ data: {} });
        expect((await upload).successful).toHaveLength(1);
        expect(done).toHaveBeenCalledWith(KEY);
    });

    it('checks an upload that ends after the artist left the page', async () => {
        api(() => ({ data: {} }));
        const upload = s3.uppy.upload();
        leave();
        await upload;
        expect(post).toHaveBeenCalledTimes(2);
    });

    it('says why an image was refused, and can try again', async () => {
        api(() => { throw Object.assign(new Error('422'), { isAxiosError: true, response: { status: 422, data: { message: 'This file is not a picture.' } } }); });
        expect((await s3.uppy.upload()).failed).toHaveLength(1);
        expect(await screen.findByRole('alert')).toHaveTextContent('This file is not a picture.');
        expect(done).not.toHaveBeenCalled();

        api(() => ({ data: {} }));
        await act(() => s3.uppy.retryAll());
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        expect(done).toHaveBeenCalledTimes(1);
    });

    it('does not check a file that did not arrive', async () => {
        post.mockRejectedValue(new Error('Network Error'));
        await expect(s3.uppy.upload()).rejects.toThrow();
        expect(post).toHaveBeenCalledTimes(1);
        expect(done).not.toHaveBeenCalled();
    });
});
