import { Asset, AssetType, Prisma } from '@prisma/client'
import { BadRequestError } from 'moonflower'

import { CloudStorageService } from './CloudStorageService.js'
import { getPrismaClient } from './dbClients/DatabaseClient.js'

export const AssetService = {
	getAsset: async (assetId: string) => {
		return await getPrismaClient().asset.findUnique({
			where: { id: assetId },
		})
	},

	isImage(asset: Asset): boolean {
		const imageTypes: AssetType[] = ['ImageEmbed', 'ImageGeneration']
		return imageTypes.includes(asset.contentType)
	},

	isFinalizedImage(asset: Asset): boolean {
		return this.isImage(asset) && asset.status === 'Finalized'
	},

	listUserAssets: async (
		userId: string,
		{
			offset,
			limit,
			sortField,
			sortDirection,
		}: { offset?: number; limit?: number; sortField?: string; sortDirection?: 'asc' | 'desc' },
	) => {
		const [assets, total] = await getPrismaClient().$transaction(async (prisma) => {
			const assetsPromise = prisma.asset.findMany({
				where: { ownerId: userId },
				include: {
					_count: {
						select: {
							references: true,
						},
					},
				},
				skip: offset ?? 0,
				take: limit ?? 12,
				orderBy: {
					[sortField ?? 'createdAt']: sortDirection ?? 'desc',
				},
			})
			const countPromise = prisma.asset.count({
				where: { ownerId: userId },
			})
			return await Promise.all([assetsPromise, countPromise])
		})
		return {
			total,
			assets: await Promise.all(
				assets.map(async (asset) => ({
					...asset,
					previewUrl: AssetService.isFinalizedImage(asset)
						? await CloudStorageService.getPresignedUrl(asset)
						: null,
				})),
			),
		}
	},

	listUserAssetsByType: async (userId: string, contentType: AssetType) => {
		return await getPrismaClient().asset.findMany({
			where: {
				ownerId: userId,
				contentType,
			},
			orderBy: { createdAt: 'desc' },
		})
	},

	listUserAssetsByTypePaginated: async (
		userId: string,
		contentType: AssetType,
		{ page, size }: { page?: number; size?: number },
	) => {
		const actualPage = page ?? 0
		const actualSize = Math.min(size ?? 20, 100)

		const where = { ownerId: userId, contentType }

		const [assets, count] = await Promise.all([
			getPrismaClient().asset.findMany({
				where,
				orderBy: { createdAt: 'desc' },
				skip: actualPage * actualSize,
				take: actualSize,
			}),
			getPrismaClient().asset.count({ where }),
		])

		return {
			assets,
			page: actualPage,
			size: actualSize,
			pageCount: Math.ceil(count / actualSize),
		}
	},

	createAsset: async (data: Prisma.AssetCreateInput) => {
		return await getPrismaClient().asset.create({
			data,
		})
	},

	updateAsset: async ({ id, ownerId }: { id: string; ownerId: string }, data: Prisma.AssetUpdateInput) => {
		return await getPrismaClient().asset.update({
			where: {
				id,
				ownerId,
			},
			data,
		})
	},

	deleteAsset: async ({ id, ownerId }: { id: string; ownerId: string }) => {
		return await getPrismaClient().asset.delete({
			where: {
				id,
				ownerId,
			},
		})
	},

	deleteUnreferencedAsset: async ({ id, ownerId }: { id: string; ownerId: string }) => {
		const { count } = await getPrismaClient().asset.deleteMany({
			where: {
				id,
				ownerId,
				references: {
					none: {},
				},
			},
		})
		return count > 0
	},

	setUserAvatar: async (userId: string, assetId: string) => {
		return await getPrismaClient().$transaction(async (prisma) => {
			const asset = await prisma.asset.findUnique({
				where: {
					id: assetId,
					ownerId: userId,
				},
			})
			if (!asset) {
				throw new BadRequestError('Target asset is not valid')
			}

			return await prisma.user.update({
				where: {
					id: userId,
				},
				data: {
					avatar: {
						connect: asset,
					},
				},
			})
		})
	},

	getUsedQuota: async (userId: string) => {
		const result = await getPrismaClient().asset.aggregate({
			_sum: {
				size: true,
			},
			where: {
				ownerId: userId,
			},
		})
		return result._sum.size ?? 0
	},

	getExpiredAssets: async (currentDate: Date) => {
		return await getPrismaClient().asset.findMany({
			where: {
				expiresAt: {
					lt: currentDate,
				},
				references: {
					none: {},
				},
			},
		})
	},

	clearReferencedAssetExpiry: async (currentDate: Date) => {
		return await getPrismaClient().asset.updateMany({
			// eslint-disable-next-line neverkin/no-opaque-destructive-filter
			where: {
				expiresAt: {
					lt: currentDate,
				},
				references: {
					some: {},
				},
			},
			data: {
				expiresAt: null,
			},
		})
	},

	getOrphanedAssets: async () => {
		return await getPrismaClient().asset.findMany({
			where: {
				expiresAt: null,
				contentType: 'ImageEmbed',
				references: {
					none: {},
				},
			},
		})
	},
}
