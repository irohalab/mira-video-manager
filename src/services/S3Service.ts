/*
 * Copyright 2026 IROHA LAB
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { inject, injectable } from 'inversify';
import { TYPES } from '@irohalab/mira-shared';
import { TranslationConfigError } from '../domains/TranslationConfigError';
import { ConfigManager } from '../utils/ConfigManager';
import {
    AbortMultipartUploadCommand,
    CompletedPart, CompleteMultipartUploadCommand,
    CreateBucketCommand,
    CreateMultipartUploadCommand, GetObjectCommand,
    HeadBucketCommand, HeadObjectCommand,
    ListBucketsCommand,
    PutObjectCommand,
    S3Client, UploadPartCommand
} from '@aws-sdk/client-s3';
import { stat, unlink } from 'fs/promises';
import { basename, extname } from 'path';
import { createReadStream, createWriteStream } from 'fs';
import { getStdLogger } from '../utils/Logger';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';

const FIVE_GIGABYTES = 5 * 1024 * 1024 * 1024;
const MULTIPART_CHUNK_SIZE = 5 * 1024 * 1024; // 5MB chunks (AWS recommends parts between 5MB and 5GB)

const MIME_TYPES_BY_EXT: { [ext: string]: string } = {
    '.mp4': 'video/mp4',
    '.m4v': 'video/mp4',
    '.mkv': 'video/x-matroska',
    '.webm': 'video/webm',
    '.avi': 'video/x-msvideo',
    '.mov': 'video/quicktime',
    '.wmv': 'video/x-ms-wmv',
    '.ts': 'video/mp2t',
    '.rm': 'application/vnd.rn-realmedia',
    '.rmvb': 'application/vnd.rn-realmedia-vbr',
    '.aac': 'audio/aac',
    '.m4a': 'audio/mp4',
    '.mp3': 'audio/mpeg',
    '.flac': 'audio/flac',
    '.wav': 'audio/wav',
    '.ogg': 'audio/ogg',
    '.opus': 'audio/opus',
    '.mka': 'audio/x-matroska',
    '.wma': 'audio/x-ms-wma',
    '.ac3': 'audio/ac3',
    '.dts': 'audio/vnd.dts',
    '.vtt': 'text/vtt; charset=utf-8',
    '.srt': 'application/x-subrip',
    '.ass': 'text/x-ssa',
    '.ssa': 'text/x-ssa',
    '.smi': 'application/x-sami',
    '.scc': 'text/plain',
    '.sbv': 'text/plain',
    '.txt': 'text/plain',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2'
};

export type S3UploadFileType = 'video' | 'image' | 'subtitle' | 'archive';

const logger = getStdLogger();

@injectable()
export class S3Service {
    private s3Client!: S3Client;

    constructor(@inject(TYPES.ConfigManager) private configManager: ConfigManager) {
        if (configManager.storageType() === 'S3') {
            this.s3Client = new S3Client(configManager.s3Config());
        }
    }

    private static parseS3Url(s3Url: string): { bucket: string, key: string } {
        const url = new URL(s3Url);
        const bucket = url.hostname;
        const encodedKey = url.pathname.startsWith("/")
            ? url.pathname.substring(1)
            : url.pathname;
        const key = decodeURIComponent(encodedKey);
        if (!bucket || !key) {
            throw new Error("Invalid S3 URL format (s3://).");
        }
        return { bucket, key };
    }

    private static async checkExits(filePath: string, isDirectory: boolean = false): Promise<boolean> {
        try {
            const statObj = await stat(filePath);
            if (isDirectory) {
                return statObj.isDirectory();
            } else {
                return statObj.isFile();
            }
        } catch (err) {
            if (err.code === 'ENOENT') {
                return false
            } else {
                throw err;
            }
        }
    }

    public static getContentType(filePath: string): string {
        const ext = extname(filePath).toLowerCase();
        return MIME_TYPES_BY_EXT[ext] || 'application/octet-stream';
    }

    public static archiveBucket(config: ConfigManager): string {
        const name = config.subtitleArchiveBucket()?.trim();
        if (!name || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(name) || name.includes('..')) {
            throw new TranslationConfigError('archiveBucket');
        }
        const { videoBucket, imageBucket } = config.s3publicConfig();
        if ([videoBucket, imageBucket].some(bucket => bucket?.toLowerCase() === name)) {
            throw new TranslationConfigError('publicBucket');
        }
        return name;
    }

    public static buildObjectKey(localFilePath: string, keyPrefix?: string): string {
        const fileBase = basename(localFilePath);
        if (keyPrefix && !fileBase.startsWith(keyPrefix)) {
            return `${keyPrefix}-${fileBase}`;
        }
        return fileBase;
    }

    public async objectExists(bucketName: string, key: string): Promise<boolean> {
        if (this.configManager.storageType() !== 'S3' || !this.s3Client) {
            return false;
        }
        try {
            await this.s3Client.send(new HeadObjectCommand({
                Bucket: bucketName,
                Key: key
            }));
            return true;
        } catch (err: any) {
            const status = err?.$metadata?.httpStatusCode;
            if (err?.name === 'NotFound' || err?.name === 'NoSuchKey' || status === 404) {
                return false;
            }
            throw err;
        }
    }

    public async resolveExistingObjectKey(
        bucketName: string,
        localFilePath: string,
        keyPrefix?: string,
        preferPrefixedFallback: boolean = false
    ): Promise<string> {
        const legacyKey = basename(localFilePath);
        const prefixedKey = S3Service.buildObjectKey(localFilePath, keyPrefix);
        if (!keyPrefix || prefixedKey === legacyKey) {
            return prefixedKey;
        }
        if (this.configManager.storageType() !== 'S3' || !this.s3Client) {
            return preferPrefixedFallback ? prefixedKey : legacyKey;
        }
        try {
            if (await this.objectExists(bucketName, prefixedKey)) {
                return prefixedKey;
            }
            if (await this.objectExists(bucketName, legacyKey)) {
                return legacyKey;
            }
        } catch (err) {
            logger.warn(
                `Failed to check S3 object existence for ${localFilePath}, using fallback key: ${(err as Error)?.message || err}`
            );
        }
        return preferPrefixedFallback ? prefixedKey : legacyKey;
    }

    public async ensureBuckets(): Promise<void> {
        if (this.configManager.storageType() !== 'S3') {
            return null;
        }
        const {videoBucket, imageBucket} = this.configManager.s3publicConfig();
        await this.ensureBucket(videoBucket);
        await this.ensureBucket(imageBucket);
    }

    public async ensureSubtitleArchiveBucket(): Promise<void> {
        if (this.configManager.storageType() !== 'S3') {
            return;
        }
        const bucket = S3Service.archiveBucket(this.configManager);
        try {
            await this.s3Client.send(new HeadBucketCommand({ Bucket: bucket }));
        } catch (error) {
            if (error?.$metadata?.httpStatusCode !== 404) {
                throw error;
            }
            logger.info('S3 subtitle archive bucket not found, creating it');
            await this.createBucket(bucket);
        }
    }

    public async upload(localFilePath: string, fileType: S3UploadFileType, keyPrefix?: string): Promise<string> {
        if (this.configManager.storageType() !== 'S3') {
            return null;
        }
        let bucketName = null;
        if (fileType === 'video' || fileType === 'subtitle') {
            bucketName = this.configManager.s3publicConfig().videoBucket;
        } else if (fileType === 'archive') {
            bucketName = S3Service.archiveBucket(this.configManager);
        } else if (fileType === 'image') {
            bucketName = this.configManager.s3publicConfig().imageBucket;
        } else {
            throw new Error('Unsupported fileType : ' + fileType);
        }

        const s3Key = S3Service.buildObjectKey(localFilePath, keyPrefix);
        const contentType = S3Service.getContentType(localFilePath);

        try {
            const stats = await stat(localFilePath);
            const fileSizeInBytes = stats.size;

            if (fileSizeInBytes <= FIVE_GIGABYTES) {
                // For files 5GB or smaller, use PutObjectCommand
                logger.info(`Starting standard upload for ${localFilePath} to s3://${bucketName}/${s3Key}`);
                const fileStream = createReadStream(localFilePath);
                const putObjectCommand = new PutObjectCommand({
                    Bucket: bucketName,
                    Key: s3Key,
                    Body: fileStream,
                    ContentLength: fileSizeInBytes, // Important for progress tracking and some S3 features
                    ContentType: contentType,
                });

                await this.s3Client.send(putObjectCommand);
                logger.info(`Successfully uploaded ${localFilePath} to s3://${bucketName}/${s3Key}`);
                return `s3://${bucketName}/${s3Key}`;
            } else {
                // For files larger than 5GB, use multipart upload
                logger.info(`Starting multipart upload for ${localFilePath} to s3://${bucketName}/${s3Key}`);

                const createMultipartUploadCommand = new CreateMultipartUploadCommand({
                    Bucket: bucketName,
                    Key: s3Key,
                    ContentType: contentType,
                });
                const {UploadId} = await this.s3Client.send(createMultipartUploadCommand);

                if (!UploadId) {
                    throw new Error("Failed to create multipart upload.");
                }

                logger.info(`Multipart upload initiated. Upload ID: ${UploadId}`);

                const completedParts: CompletedPart[] = [];
                const fileStream = createReadStream(localFilePath, {highWaterMark: MULTIPART_CHUNK_SIZE});
                let partNumber = 1;
                let accumulatedBytes = 0;

                try {
                    for await (const chunk of fileStream) {
                        const uploadPartCommand = new UploadPartCommand({
                            Bucket: bucketName,
                            Key: s3Key,
                            UploadId,
                            PartNumber: partNumber,
                            Body: chunk,
                            ContentLength: chunk.length,
                        });

                        const {ETag} = await this.s3Client.send(uploadPartCommand);
                        if (!ETag) {
                            throw new Error(`Failed to upload part ${partNumber}. ETag is missing.`);
                        }

                        completedParts.push({PartNumber: partNumber, ETag});
                        accumulatedBytes += chunk.length;
                        logger.info(`Uploaded part ${partNumber} (${(accumulatedBytes / fileSizeInBytes * 100).toFixed(2)}%)`);
                        partNumber++;
                    }

                    const completeMultipartUploadCommand = new CompleteMultipartUploadCommand({
                        Bucket: bucketName,
                        Key: s3Key,
                        UploadId,
                        MultipartUpload: {
                            Parts: completedParts,
                        },
                    });

                    await this.s3Client.send(completeMultipartUploadCommand);
                    logger.info(`Successfully completed multipart upload for ${localFilePath} to s3://${bucketName}/${s3Key}`);
                    return `s3://${bucketName}/${s3Key}`;

                } catch (uploadError) {
                    console.error("Error during multipart upload. Aborting...", uploadError);
                    const abortMultipartUploadCommand = new AbortMultipartUploadCommand({
                        Bucket: bucketName,
                        Key: s3Key,
                        UploadId,
                    });
                    await this.s3Client.send(abortMultipartUploadCommand);
                    logger.info("Multipart upload aborted.");
                    throw uploadError; // Re-throw the error after aborting
                }
            }
        } catch (error) {
            console.error(`Upload failed for ${localFilePath}:`, error);
            throw error; // Re-throw the error to be handled by the caller
        }
    }

    public async download(s3Url: string, destPath: string): Promise<void> {
        let s3Bucket: string;
        let s3Key: string;

        try {
            const parsedUrl = S3Service.parseS3Url(s3Url);
            s3Bucket = parsedUrl.bucket;
            s3Key = parsedUrl.key;
        } catch (error) {
            console.error("Invalid S3 URL:", error);
            throw error; // Re-throw the parsing error
        }

        console.log(`Attempting to download s3://${s3Bucket}/${s3Key} to ${destPath}`);

        try {
            const getObjectCommand = new GetObjectCommand({
                Bucket: s3Bucket,
                Key: s3Key,
            });

            const response = await this.s3Client.send(getObjectCommand);

            if (!response.Body || !(response.Body instanceof Readable)) {
                throw new Error("S3 object body is not a readable stream.");
            }

            const fileStream = createWriteStream(destPath);

            // Use pipeline to handle stream errors and backpressure correctly
            await pipeline(response.Body, fileStream);

            console.log(`Successfully downloaded s3://${s3Bucket}/${s3Key} to ${destPath}`);
        } catch (error) {
            console.error(
                `Failed to download s3://${s3Bucket}/${s3Key} to ${destPath}:`,
                error,
            );
            // Attempt to clean up partially downloaded file on error
            if (await S3Service.checkExits(destPath)) {
                try {
                    await unlink(destPath);
                    console.log(`Cleaned up partially downloaded file: ${destPath}`);
                } catch (cleanupError) {
                    console.error(`Failed to clean up partial file ${destPath}:`, cleanupError);
                }
            }
            throw error; // Re-throw the error to be handled by the caller
        }
    }

    private async ensureBucket(bucketName: string): Promise<void> {
        const result = await this.s3Client.send(new ListBucketsCommand());
        if (!result.Buckets.some(bucket => bucket.Name === bucketName)) {
            logger.info(`${bucketName} not found, creating...`);
            await this.createBucket(bucketName);
            logger.info(`${bucketName} created!`);
        }
    }

    private async createBucket(bucketName: string): Promise<void> {
        try {
            await this.s3Client.send(new CreateBucketCommand({ Bucket: bucketName }));
        } catch (error) {
            // Another instance may have created the bucket after the existence check.
            if (error?.name !== 'BucketAlreadyOwnedByYou') {
                throw error;
            }
        }
    }
}