import {
	DeleteObjectCommand,
	GetObjectCommand,
	HeadObjectCommand,
	PutObjectCommand,
	S3Client,
} from '@aws-sdk/client-s3'
import { createPresignedPost } from '@aws-sdk/s3-presigned-post'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { Asset, AssetStatus, AssetType, Prisma, User, UserLevel } from '@prisma/client'
import { SecretService } from '@src/ts-shared/node/services/SecretService.js'
import { BadRequestError } from 'moonflower'

import { AssetService } from './AssetService.js'
import { ImageService } from './ImageService.js'
import { RedisCacheService } from './RedisCacheService.js'

const extensionToContentType: Record<string, string> = {
	png: 'image/png',
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	gif: 'image/gif',
	webp: 'image/webp',
	svg: 'image/svg+xml',
}

function getContentType(extension: string): string {
	return extensionToContentType[extension.toLowerCase()] ?? 'application/octet-stream'
}

const BUCKET_ID = SecretService.getSecret('s3-bucket-id')
const isDevelopment = SecretService.getSecret('environment') === 'development'
const isCI = SecretService.getSecret('environment') === 'ci'

const s3Client = new S3Client({
	forcePathStyle: isDevelopment || isCI,
	endpoint: SecretService.getSecret('s3-endpoint'),
	region: 'us-east-1',
	credentials: {
		accessKeyId: SecretService.getSecret('s3-access-key-id'),
		secretAccessKey: SecretService.getSecret('s3-access-key-secret'),
	},
})

export const CloudStorageService = {
	getFileAsBuffer: async (bucketKey: string, byteRange?: { start: number; end: number }) => {
		const command = new GetObjectCommand({
			Bucket: BUCKET_ID,
			Key: bucketKey,
			Range: byteRange ? `bytes=${byteRange.start}-${byteRange.end}` : undefined,
		})
		const output = await s3Client.send(command)
		if (!output.Body) {
			throw new BadRequestError('Target asset is not valid')
		}
		return Buffer.from(await output.Body.transformToByteArray())
	},

	getFileAsString: async (bucketKey: string) => {
		const buffer = await CloudStorageService.getFileAsBuffer(bucketKey)
		return buffer.toString('utf-8')
	},

	getUserSingleFileLimit: async (user: User) => {
		const megabyte = 1024 * 1024 // 1 MB
		switch (user.level) {
			case UserLevel.Guest:
			case UserLevel.Free:
				return 10 * megabyte
			case UserLevel.Premium:
				return 100 * megabyte
			case UserLevel.Admin:
				return 300 * megabyte
		}
	},

	getUserRemainingQuota: async (user: User) => {
		const totalQuota = (() => {
			const megabyte = 1024 * 1024 // 1 MB
			const gigabyte = megabyte * 1024 // 1 GB
			switch (user.level) {
				case UserLevel.Guest:
				case UserLevel.Free:
					return 100 * megabyte
				case UserLevel.Premium:
					return 1 * gigabyte
				case UserLevel.Admin:
					return 10 * gigabyte
			}
		})()
		const usedQuota = await AssetService.getUsedQuota(user.id)
		return {
			remaining: totalQuota - usedQuota,
			used: usedQuota,
			total: totalQuota,
		}
	},

	getUploadKey: (asset: Pick<Asset, 'id' | 'ownerId' | 'originalFileExtension' | 'contentType'>) => {
		const bucketKey = `rhea/users/${asset.ownerId}/${asset.contentType.toLowerCase()}/${asset.id}`
		return CloudStorageService.appendFileExtension(bucketKey, asset.originalFileExtension)
	},

	appendFileExtension: (fileName: string, extension: string) => {
		const safeExtension = extension.replace(/[^a-zA-Z0-9]|^\.+/g, '')
		return `${fileName}${safeExtension ? '.' + safeExtension : ''}`
	},

	ensureStorageQuota: async (user: User, fileSize: number) => {
		const singleFileLimit = await CloudStorageService.getUserSingleFileLimit(user)
		if (fileSize > singleFileLimit) {
			throw new BadRequestError('File size exceeds the maximum allowed size')
		}

		const usedQuota = await AssetService.getUsedQuota(user.id)
		const totalQuota = await CloudStorageService.getUserRemainingQuota(user)
		if (usedQuota + fileSize > totalQuota.remaining) {
			throw new BadRequestError('Insufficient storage quota')
		}
	},

	createUploadPresignedUrl: async ({
		userId,
		fileName,
		fileSize,
		assetType,
	}: {
		userId: string
		fileName: string
		fileSize: number
		assetType: AssetType
	}) => {
		const assetId = crypto.randomUUID()
		const filenameOnly = fileName.split('.').slice(0, -1).join('.')
		const extension = fileName.split('.').pop() ?? ''

		const asset = await AssetService.createAsset({
			id: assetId,
			size: fileSize,
			originalFileName: filenameOnly,
			originalFileExtension: extension,
			contentType: assetType,
			bucketKey: CloudStorageService.getUploadKey({
				id: assetId,
				ownerId: userId,
				originalFileExtension: extension,
				contentType: assetType,
			}),
			expiresAt: new Date(Date.now() + 600 * 1000), // 10 minute upload window, updated on finalize
			owner: {
				connect: {
					id: userId,
				},
			},
		})

		const { url, fields } = await createPresignedPost(s3Client, {
			Bucket: BUCKET_ID,
			Key: asset.bucketKey,
			Conditions: [['content-length-range', 0, fileSize]],
			Expires: 1800, // 30 minutes
		})

		const publicUrl = url.replace('http://s3-minio:9000', '')

		return { asset, url: publicUrl, fields: fields as Record<string, string> }
	},

	finalizeAssetUpload: async (assetId: string) => {
		const asset = await AssetService.getAsset(assetId)
		if (!asset) {
			throw new BadRequestError('Target asset is not valid')
		}

		// If already finalized, we're done
		if (asset.status === AssetStatus.Finalized) {
			return asset
		}

		// Check if file exists in S3
		try {
			await s3Client.send(
				new HeadObjectCommand({
					Bucket: BUCKET_ID,
					Key: asset.bucketKey,
				}),
			)

			const expiresAt = (() => {
				if (asset.contentType === 'ImageEmbed') {
					return null
				}
				return new Date(Date.now() + 3600 * 1000) // 1 hour from now
			})()

			const assetMetadataFields = await fetchAssetFields(asset)

			// If we get here, file exists in S3. Mark as finalized.
			return await AssetService.updateAsset(asset, {
				status: AssetStatus.Finalized,
				expiresAt,
				...assetMetadataFields,
			})
		} catch (error: unknown) {
			if (error instanceof Error && error.name === 'NotFound') {
				// File doesn't exist in S3
				return asset
			}
			throw error
		}
	},

	uploadAsset: async ({
		userId,
		fileName,
		fileBuffer,
		assetType,
		expiresAt,
	}: {
		userId: string
		fileName: string
		fileBuffer: Buffer
		assetType: AssetType
		expiresAt?: Date
	}): Promise<Asset> => {
		const assetId = crypto.randomUUID()
		const filenameOnly = fileName.split('.').slice(0, -1).join('.')
		const extension = fileName.split('.').pop() ?? ''
		const fileSize = fileBuffer.length

		// Create the asset record
		const asset = await AssetService.createAsset({
			id: assetId,
			size: fileSize,
			originalFileName: filenameOnly,
			originalFileExtension: extension,
			contentType: assetType,
			expiresAt,
			bucketKey: CloudStorageService.getUploadKey({
				id: assetId,
				ownerId: userId,
				originalFileExtension: extension,
				contentType: assetType,
			}),
			owner: {
				connect: {
					id: userId,
				},
			},
		})

		// Upload the file to S3
		await s3Client.send(
			new PutObjectCommand({
				Bucket: BUCKET_ID,
				Key: asset.bucketKey,
				Body: fileBuffer,
				ContentType: getContentType(extension),
			}),
		)

		// Finalize the asset
		return await CloudStorageService.finalizeAssetUpload(assetId)
	},

	getPresignedUrl: async (
		assetOrId: string | Asset,
		options: { expiresInSeconds?: number; disposition?: 'inline' | 'attachment' } = {},
	) => {
		const disposition = options.disposition ?? 'inline'
		const expiresInSeconds = options.expiresInSeconds ?? 3600

		const asset = await (async () => {
			if (typeof assetOrId === 'object') {
				return assetOrId
			}

			const asset = await AssetService.getAsset(assetOrId)
			if (!asset) {
				throw new BadRequestError('Target asset is not valid')
			}
			return asset
		})()

		if (asset.status !== AssetStatus.Finalized) {
			throw new BadRequestError('Asset is not ready for download')
		}

		const cacheKey = asset.id + '/' + disposition
		const cacheEntry = await RedisCacheService.getCacheEntry('assetPresignedUrl', cacheKey)
		if (cacheEntry?.url) {
			return cacheEntry.url
		}

		const fullName = asset.originalFileExtension
			? `${asset.originalFileName}.${asset.originalFileExtension}`
			: asset.originalFileName
		const safeName = fullName.replace(/[\x00-\x1f"\\]/g, '_')
		const command = new GetObjectCommand({
			Bucket: BUCKET_ID,
			Key: asset.bucketKey,
			ResponseContentDisposition: `${disposition}; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`,
			ResponseContentType: getContentType(asset.originalFileExtension),
		})

		const url = await getSignedUrl(s3Client, command, { expiresIn: expiresInSeconds })
		const publicUrl = url.replace('http://s3-minio:9000', '')

		await RedisCacheService.upsertCacheEntry({
			type: 'assetPresignedUrl',
			key: cacheKey,
			value: { url: publicUrl },
			expiresInSeconds: Math.max(10, expiresInSeconds - 600), // Evict cache 10 mins before the url expires
		})

		return publicUrl
	},

	deleteAssetFile: async (asset: Asset) => {
		await AssetService.deleteAsset(asset)
		await s3Client.send(
			new DeleteObjectCommand({
				Bucket: BUCKET_ID,
				Key: asset.bucketKey,
			}),
		)
	},

	deleteUnreferencedAssetFile: async (asset: Asset) => {
		const result = await AssetService.deleteUnreferencedAsset(asset)
		if (result) {
			await s3Client.send(
				new DeleteObjectCommand({
					Bucket: BUCKET_ID,
					Key: asset.bucketKey,
				}),
			)
		}
	},

	uploadGeneratedImage: async ({
		assetId,
		fileBuffer,
		imageWidth,
		imageHeight,
	}: {
		assetId: string
		userId: string
		fileName: string
		fileBuffer: Buffer
		imageWidth?: number
		imageHeight?: number
	}): Promise<Asset> => {
		const asset = await AssetService.getAsset(assetId)
		if (!asset) {
			throw new Error(`Asset ${assetId} not found`)
		}

		// Upload file to S3
		await s3Client.send(
			new PutObjectCommand({
				Bucket: BUCKET_ID,
				Key: asset.bucketKey,
				Body: fileBuffer,
				ContentType: getContentType(asset.originalFileExtension),
			}),
		)

		// Update asset with final size, dimensions, and mark as Finalized
		return await AssetService.updateAsset(asset, {
			size: fileBuffer.length,
			status: AssetStatus.Finalized,
			imageWidth: imageWidth ?? null,
			imageHeight: imageHeight ?? null,
		})
	},

	cleanUpExpiredAssets: async () => {
		const currentDate = new Date()
		await AssetService.clearReferencedAssetExpiry(currentDate)
		const expiredAssets = await AssetService.getExpiredAssets(currentDate)
		if (expiredAssets.length > 0) {
			console.info(`Cleaning up ${expiredAssets.length} expired assets`)
		}
		for (const asset of expiredAssets) {
			try {
				await CloudStorageService.deleteUnreferencedAssetFile(asset)
			} catch (error) {
				console.error(`Failed to delete asset ${asset.id}:`, error)
			}
		}
	},

	cleanUpOrphanedAssets: async () => {
		const orphanedAssets = await AssetService.getOrphanedAssets()
		if (orphanedAssets.length > 0) {
			console.info(`Queueing up ${orphanedAssets.length} orphaned assets for deletion`)
		}
		for (const asset of orphanedAssets) {
			await AssetService.updateAsset(asset, { expiresAt: new Date(Date.now() + 3600 * 1000) })
		}
	},
}

async function fetchAssetFields(asset: Asset): Promise<Prisma.AssetUpdateInput> {
	if (!AssetService.isImage(asset)) {
		return {}
	}

	const buffer = await CloudStorageService.getFileAsBuffer(asset.bucketKey, { start: 0, end: 65535 })
	const { width, height } = await ImageService.validateImage(buffer)

	return {
		imageWidth: width,
		imageHeight: height,
	}
}
