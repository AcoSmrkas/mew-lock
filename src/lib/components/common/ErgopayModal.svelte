<script lang="ts">
	import ErgoPayWindow from 'mew-shared-ui/components/ErgoPayWindow.svelte';
	import { wallet } from '$lib/common/wallet.ts';

	export let showErgopayModal: boolean;
	export let isAuth = false;
	export let unsignedTx: any = undefined;
	export let onBtnClick: any = undefined;
	export let onTxSubmitted: any = undefined;
</script>

<ErgoPayWindow
	bind:open={showErgopayModal}
	{wallet}
	signIn={isAuth}
	{unsignedTx}
	{onBtnClick}
	onTx={onTxSubmitted}
>
	<svelte:fragment slot="btn"><slot name="btn">Close</slot></svelte:fragment>
</ErgoPayWindow>
