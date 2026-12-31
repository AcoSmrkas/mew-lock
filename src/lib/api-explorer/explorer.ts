import JSONbig from 'json-bigint-native';
import { createExplorer } from 'mew-shared-ui/chain';

const chain = createExplorer({ parse: JSONbig.parse });

export const { updateTempBoxes, clearTempBoxes, fetchBoxes, fetchConfirmedBalance, getBlockHeight } =
	chain;

export async function fetchContractBoxFromTx(txid: string) {
	return (await chain.fetchTx(txid))?.outputs[0] ?? null;
}
