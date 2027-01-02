import Uppy from '@uppy/core';
import AwsS3 from '@uppy/aws-s3';
import Dashboard from '@uppy/dashboard';
import { UppyContextProvider, useUppyContext } from '@uppy/react';
import { useMemo, useEffect, useRef } from 'react';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/errors';

import '@uppy/core/css/style.min.css';
import '@uppy/dashboard/css/style.min.css';

interface Props {
    artworkId: number;
    onComplete?: (imageKey: string) => void;
}

function UploadWidget() {
    const containerRef = useRef<HTMLDivElement>(null);
    const { uppy } = useUppyContext();

    useEffect(() => {
        if (!containerRef.current) return;
        if (!uppy.getPlugin('Dashboard')) {
            uppy.use(Dashboard, {
                inline: true,
                target: containerRef.current,
                height: 350,
                hideProgressDetails: false,
                note: 'JPEG, PNG or WebP up to 10 MB',
                proudlyDisplayPoweredByUppy: false,
            });
        }
    }, [uppy]);

    return <div ref={containerRef} className="artwork-image-upload" />;
}

/**
 * Artist image upload widget for a single Artwork.
 *
 * Flow:
 *   1. signRequest asks the API for a signed address. The API chooses the key.
 *   2. PUT directly to S3 (AwsS3 plugin).
 *   3. The upload-success handler tells the API that the file is there.
 */
export default function ArtworkImageUpload({ artworkId, onComplete }: Props) {
    const complete = useRef(onComplete);
    useEffect(() => { complete.current = onComplete; }, [onComplete]);

    const uppy = useMemo(
        () => {
            const instance = new Uppy({
                restrictions: {
                    maxNumberOfFiles: 1,
                    allowedFileTypes: ['image/jpeg', 'image/png', 'image/webp'],
                    maxFileSize: 10 * 1024 * 1024,
                },
                autoProceed: false,
            }).use(AwsS3, {
                async signRequest(request) {
                    if (request.method !== 'PUT' || 'uploadId' in request) throw new Error('Only single uploads are supported.');
                    const { data } = await api.post<{ upload_url: string; key: string }>(`/artworks/${artworkId}/images/presign`, {
                        filename: request.key,
                        content_type: request.contentType,
                    });
                    return { url: data.upload_url, key: data.key };
                },
            });

            // Belongs to the upload and not to the widget: an artist who leaves this page keeps the image.
            instance.on('upload-success', async (_file, response) => {
                // The API chose the key when it signed the request, and Uppy gives it back.
                const { key } = response.body as unknown as { key: string };
                try {
                    await api.post(`/artworks/${artworkId}/images/confirm`, { key });
                    complete.current?.(key);
                } catch (error) {
                    instance.info(errorMessage(error, 'The image was uploaded but could not be confirmed. Please try again.'), 'error', 10_000);
                }
            });
            return instance;
        },
        [artworkId],
    );

    return (
        <UppyContextProvider uppy={uppy}>
            <UploadWidget />
        </UppyContextProvider>
    );
}
