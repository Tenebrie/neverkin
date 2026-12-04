import { Prisma } from '@prisma/client'

import { getPrismaClient } from '../dbClients/DatabaseClient.js'

export function makeTouchWorldQuery(worldId: string, prisma?: Prisma.TransactionClient) {
	return getPrismaClient(prisma).world.update({
		// eslint-disable-next-line neverkin/no-opaque-destructive-filter
		where: {
			id: worldId,
		},
		data: {
			id: worldId,
		},
		select: {
			id: true,
			updatedAt: true,
		},
	})
}
