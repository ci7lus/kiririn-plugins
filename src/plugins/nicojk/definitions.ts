import sayaDefinitions from "./vendor/saya-definitions.json";

export interface ChannelDefinition {
	type: string;
	name: string;
	serviceIds: number[];
	networkId: number;
	nicojkId?: number;
	nicoliveCommunityIds?: string[];
	miyoutvId?: string;
	boardIds?: string[];
	syobocalId?: number;
}

export interface FiveChBoardDefinition {
	id: string;
	name: string;
	server: string;
	board: string;
	keywords?: string[];
}

export interface NicoJKChannelDefinition extends ChannelDefinition {
	jkId: string | null;
	fiveChBoards?: FiveChBoardDefinition[];
}

function normalizeNetworkId(networkId: number) {
	return networkId > 31744 ? networkId >> 11 : networkId;
}

function toNicoJKChannelDefinition(
	channel: ChannelDefinition,
): NicoJKChannelDefinition {
	const boardIds = new Set(channel.boardIds || []);
	return {
		...channel,
		jkId: channel.nicojkId ? `jk${channel.nicojkId}` : null,
		fiveChBoards: sayaDefinitions.boards
			.filter((board) => boardIds.has(board.id))
			.map((board) => ({
				...board,
				keywords:
					"keywords" in board && Array.isArray(board.keywords)
						? [...board.keywords]
						: undefined,
			})),
	};
}

export async function loadDefinitions(): Promise<ChannelDefinition[]> {
	return sayaDefinitions.channels.map((channel) => ({
		...channel,
		serviceIds: [...channel.serviceIds],
		nicoliveCommunityIds: channel.nicoliveCommunityIds
			? [...channel.nicoliveCommunityIds]
			: undefined,
		boardIds: channel.boardIds ? [...channel.boardIds] : undefined,
	}));
}

export async function getAllChannelDefinitions(): Promise<
	NicoJKChannelDefinition[]
> {
	const channels = await loadDefinitions();
	return channels.map(toNicoJKChannelDefinition);
}

export async function getChannelDefinition(
	serviceId: number,
	networkId: number,
): Promise<NicoJKChannelDefinition | null> {
	const channels = await loadDefinitions();
	const matched = channels.find(
		(channel) =>
			channel.serviceIds.includes(serviceId) &&
			channel.networkId === normalizeNetworkId(networkId),
	);

	return matched ? toNicoJKChannelDefinition(matched) : null;
}

export async function getJkInfo(
	serviceId: number,
	networkId: number,
): Promise<{ jkId: string; name: string } | null> {
	const matched = await getChannelDefinition(serviceId, networkId);
	if (matched?.jkId) {
		return { jkId: matched.jkId, name: matched.name };
	}

	return null;
}
