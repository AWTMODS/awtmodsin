import type { UploadApiResponse } from "cloudinary";

export async function uploadImageToCloudinary(
  fileBuffer: Buffer,
  folder = "awtmods"
): Promise<{ url: string; public_id: string; format: string }> {
  // Sanitize CLOUDINARY_URL if malformed so the SDK doesn't throw on import
  const rawUrl = (process.env.CLOUDINARY_URL || "").trim().replace(/^['"]|['"]$/g, "");
  if (rawUrl && !rawUrl.startsWith("cloudinary://")) {
    delete process.env.CLOUDINARY_URL;
  } else if (rawUrl) {
    process.env.CLOUDINARY_URL = rawUrl;
  }

  const { v2: cloudinary } = await import("cloudinary");

  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
    secure: true,
  });

  return new Promise((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_stream(
      {
        folder,
        resource_type: "image",
        transformation: [
          { quality: "auto", fetch_format: "auto" }, // Automatic modern format (AVIF/WebP) & compression
        ],
      },
      (error, result?: UploadApiResponse) => {
        if (error || !result) {
          return reject(error || new Error("Cloudinary upload failed"));
        }
        resolve({
          url: result.secure_url,
          public_id: result.public_id,
          format: result.format,
        });
      }
    );

    uploadStream.end(fileBuffer);
  });
}

