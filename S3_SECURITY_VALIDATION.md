# ARTeuCtion — Uploaded images

_Updated 2026-12-30. Describes the NestJS API: `artwork-image.service.ts` and `artwork-picture.ts` in `apps/api/src/artwork`, and `apps/api/src/s3/s3.service.ts`._

An upload is private until the API has opened it. This happens in the request that confirms the upload, so the artist learns at once why a file was refused.

1. `POST /artworks/{artwork}/images/presign` with `content_type` and `size_bytes` gives an address in `quarantine/{artwork}/`. The type and size are part of the signature. The storage refuses anything else.
2. The browser sends the file to that address.
3. `POST /artworks/{artwork}/images/confirm` with the `key` reads the file and decodes the whole picture.
   - A real picture is stored as `artworks/{artwork}/images/{upload}.{jpg,png,webp,tif}`. Its type comes from its content.
   - Three WebP copies are stored next to it, in `derivatives/`: `thumb` (400 × 400), `medium` (800 wide) and `large` (1600 wide).
   - Then the artwork gets the new image. If a step fails, the artwork keeps its old one, and the same upload can be confirmed again.
   - A file that is not a picture is deleted.

| Risk | Protection |
|---|---|
| A script or page sent as an image | The whole picture is decoded. Only the JPEG, PNG, WebP and TIFF decoders are enabled |
| A larger file than announced | The size is signed, at most 50 MB. The API also stops reading at that size |
| A small file with a huge picture | At most 65 million pixels, 30 seconds, one picture at a time |
| The place where a photo was taken | The copies have no metadata. The original is only for its artist and the staff |
| An upload for another artwork | The API chooses the key, and the artist must be able to edit the artwork |

## Settings of the bucket

`node dist/commands/prepare-storage.js` in the image of the API makes the bucket and these settings. It keeps those that exist already, sets the rest also when one of them fails, and then ends with an error.

- **Public reading only for `artworks/*/images/derivatives/*`.** Originals, `quarantine/` and `books/` must stay private. The API sets no ACL, because new buckets do not accept one.
- **Block public access (Amazon):** `BlockPublicPolicy` and `RestrictPublicBuckets` off, or Amazon refuses the policy above. `BlockPublicAcls` and `IgnorePublicAcls` stay on. The command does this for a bucket that it makes, and with `--replace`. If the whole account blocks public access, only you can change that.
- **CORS:** allow `PUT` from the address of the website, with the header `content-type`. MinIO has no such setting for one bucket. There it is `MINIO_API_CORS_ALLOW_ORIGIN` for the whole server.
- **Lifecycle:** delete what stays in `quarantine/` and `books/staging/` for more than a day. These are uploads that nobody confirmed.
- `AWS_URL` is the public address of the bucket or its CDN. The website needs the same address in `VITE_STORAGE_URL`.
- MinIO and similar storages also need `AWS_ENDPOINT_URL` and `AWS_USE_PATH_STYLE_ENDPOINT=true`.

## Not verified

- CI uploads an image from outside to an S3 server of its own (Versity) with these settings. No upload has reached a bucket of a cloud provider, and the answer to a wrong size or type is not verified.
- An image that was replaced stays in the storage. Nothing deletes it yet.
- There is no virus scan. Browsers get only the new WebP copies, never the uploaded bytes, except the artist and the staff.
- One picture of 65 million pixels needs up to 500 MB of memory in the worst case. Common photos need far less.
