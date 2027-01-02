import Uppy from '@uppy/core';
import AwsS3 from '@uppy/aws-s3';
import Dashboard from '@uppy/dashboard';
import { UppyContextProvider, useUppyContext } from '@uppy/react';
import { useMemo, useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/errors';

import '@uppy/core/css/style.min.css';
import '@uppy/dashboard/css/style.min.css';

interface Props {
    artworkId: number;
    onComplete?: (imageKey: string) => void;
    /** The artist took the file away while it was checked, but the artwork has it now. */
    onLateChange?: () => void;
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
 *   3. The API opens the file, checks it and makes the public copies. Uppy shows this as a last step.
 */
export default function ArtworkImageUpload({ artworkId, onComplete, onLateChange }: Props) {
    const tell = useRef({ onComplete, onLateChange });
    useEffect(() => { tell.current = { onComplete, onLateChange }; }, [onComplete, onLateChange]);

    /** Why the API refused the image. Uppy itself shows this only in a tooltip. */
    const [refusal, setRefusal] = useState<string | null>(null);

    const uppy = useMemo(
        () => {
            const instance: Uppy = new Uppy({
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
                        content_type: request.contentType,
                        size_bytes: instance.getFiles()[0].size, // the storage takes exactly this many bytes
                    }).catch((error) => {
                        const reason = errorMessage(error, 'The upload could not begin. Please try again.');
                        setRefusal(reason);
                        throw new Error(reason);
                    });
                    return { url: data.upload_url, key: data.key };
                },
            });

            // Belongs to the upload and not to the widget: an artist who leaves this page keeps the image.
            instance.addPostProcessor(async ([id]) => {
                const file = instance.getFile(id);
                if (!file || file.error) return;
                instance.emit('postprocess-progress', file, { mode: 'indeterminate', message: 'Checking the image…' });
                // The API chose the key when it signed the request, and Uppy gives it back.
                const { key } = file.response!.body as unknown as { key: string };
                try {
                    await api.post(`/artworks/${artworkId}/images/confirm`, { key });
                    if (instance.getFile(id)) tell.current.onComplete?.(key);
                    else tell.current.onLateChange?.();
                } catch (error) {
                    if (!instance.getFile(id)) return; // taken away meanwhile
                    const reason = errorMessage(error, 'The image could not be checked. Please try again.');
                    instance.emit('upload-error', file, new Error(reason));
                    // Uppy now offers to try again. Without this it would not upload the file a second time.
                    const { progress } = instance.getFile(id);
                    instance.setFileState(id, { progress: { ...progress, uploadComplete: false, percentage: 0 } });
                    setRefusal(reason);
                }
            });
            instance.on('upload', () => setRefusal(null));
            instance.on('file-removed', () => setRefusal(null));
            return instance;
        },
        [artworkId],
    );

    return (
        <UppyContextProvider uppy={uppy}>
            <UploadWidget />
            {refusal && <p role="alert" className="mt-2 text-sm text-red-600">{refusal}</p>}
        </UppyContextProvider>
    );
}
