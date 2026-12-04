import { BadRequestError } from 'moonflower'

import { getPrismaClient } from '../dbClients/DatabaseClient.js'

export const fetchWorldEventOrThrow = async ({ eventId, worldId }: { eventId: string; worldId: string }) => {
	const event = await getPrismaClient().worldEvent.findFirst({
		where: {
			id: eventId,
			worldId,
		},
	})
	if (!event) {
		throw new BadRequestError(`Unable to find event.`)
	}
	return event
}
