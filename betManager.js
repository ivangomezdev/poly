import fs from 'fs/promises';
import path from 'path';
import StakeBettingClient from './stakeBetting.js';
import PolymarketBettingClient from './polymarketBetting.js';

const BETS_FILE = path.join(process.cwd(), 'placed_bets.json');

class BetManager {
    constructor(stakeConsumer = null) {
        this.stakeConsumer = stakeConsumer;
        this.stakeBettingClient = null;
        this.polymarketBettingClient = null;
        this.betAmount = 10; // Default bet amount in USD
    }

    setBetAmount(amount) {
        this.betAmount = amount;
    }

    async initializeStakeBetting() {
        if (!this.stakeBettingClient) {
            console.log('[BetManager] Inicializando cliente de apuestas de Stake...');
            this.stakeBettingClient = new StakeBettingClient();
            await this.stakeBettingClient.initialize();
        }
        return this.stakeBettingClient;
    }

    async initializePolymarketBetting() {
        if (!this.polymarketBettingClient) {
            console.log('[BetManager] Inicializando cliente de apuestas de Polymarket...');
            this.polymarketBettingClient = new PolymarketBettingClient();
            await this.polymarketBettingClient.initialize();
        }
        return this.polymarketBettingClient;
    }

    async placeBetOnStake(opportunity) {
        try {
            console.log(`\n💰 Placing bet on STAKE...`);
            console.log(`   Match: ${opportunity.match}`);
            console.log(`   Selection: ${opportunity.selection}`);
            console.log(`   Odds: ${opportunity.stakeOdds}`);
            console.log(`   Amount: $${this.betAmount}`);

            // Verificar que el cliente esté inicializado
            if (!this.stakeBettingClient || !this.stakeBettingClient.isInitialized) {
                console.log('[BetManager] ⚠️ Cliente no inicializado, inicializando ahora...');
                await this.initializeStakeBetting();
            }

            // Preparar datos de la apuesta
            const betData = {
                teamName: opportunity.selection,
                eventName: opportunity.match,
                amount: this.betAmount,
                stakeOdds: opportunity.stakeOdds
            };

            // Colocar apuesta usando el cliente de Stake
            const betResult = await this.stakeBettingClient.placeBet(betData);

            const stakeResponse = {
                platform: 'Stake',
                timestamp: new Date().toISOString(),
                match: opportunity.match,
                selection: opportunity.selection,
                odds: opportunity.stakeOdds,
                amount: this.betAmount,
                potentialWin: betResult.success ? betResult.potentialWin : 0,
                selectionId: opportunity.stakeSelectionId,
                fixtureId: opportunity.stakeFixtureId,
                status: betResult.success ? 'placed' : 'failed',
                response: betResult,
                betId: betResult.betId || null,
                oddsChanged: betResult.oddsChanged || false,
                suspended: betResult.suspended || false
            };

            if (betResult.success) {
                console.log(`   ✅ Stake bet placed successfully`);
                if (betResult.note) {
                    console.log(`   ℹ️  ${betResult.note}`);
                }
            } else {
                console.log(`   ❌ Stake bet failed: ${betResult.error}`);
            }

            return stakeResponse;

        } catch (error) {
            console.error(`   ❌ Error placing bet on Stake:`, error.message);
            return {
                platform: 'Stake',
                timestamp: new Date().toISOString(),
                match: opportunity.match,
                selection: opportunity.selection,
                odds: opportunity.stakeOdds,
                amount: this.betAmount,
                status: 'error',
                error: error.message
            };
        }
    }

    async placeBetOnPolymarket(opportunity) {
        try {
            console.log(`\n💰 Placing bet on POLYMARKET...`);
            console.log(`   Match: ${opportunity.match}`);
            console.log(`   Selection: ${opportunity.selection}`);
            console.log(`   Odds: ${opportunity.polymarketOdds}`);
            console.log(`   Amount: $${this.betAmount}`);

            // Inicializar cliente de Polymarket si no está inicializado
            await this.initializePolymarketBetting();

            // Preparar datos de la apuesta
            const betData = {
                marketId: opportunity.polymarketSelectionId,
                amount: this.betAmount,
                odds: opportunity.polymarketOdds,
                side: 'BUY'
            };

            // Colocar apuesta usando el cliente de Polymarket
            const betResult = await this.polymarketBettingClient.placeBet(betData);

            const polymarketResponse = {
                platform: 'Polymarket',
                timestamp: new Date().toISOString(),
                match: opportunity.match,
                selection: opportunity.selection,
                odds: opportunity.polymarketOdds,
                amount: this.betAmount,
                potentialWin: betResult.success ? betResult.potentialWin : 0,
                marketId: opportunity.polymarketSelectionId,
                eventId: opportunity.polymarketEventId,
                status: betResult.success ? 'placed' : 'failed',
                response: betResult,
                orderId: betResult.orderId || null
            };

            if (betResult.success) {
                console.log(`   ✅ Polymarket bet placed successfully`);
                console.log(`   Order ID: ${betResult.orderId}`);
            } else {
                console.log(`   ❌ Polymarket bet failed: ${betResult.error}`);
            }

            return polymarketResponse;

        } catch (error) {
            console.error(`   ❌ Error placing bet on Polymarket:`, error.message);
            return {
                platform: 'Polymarket',
                timestamp: new Date().toISOString(),
                match: opportunity.match,
                selection: opportunity.selection,
                odds: opportunity.polymarketOdds,
                amount: this.betAmount,
                status: 'error',
                error: error.message
            };
        }
    }

    async placeBetsOnBothPlatforms(opportunity) {
        console.log(`\n🎯 OPPORTUNITY DETECTED - Placing bets on BOTH platforms`);
        console.log(`   Match: ${opportunity.match}`);
        console.log(`   Selection: ${opportunity.selection}`);
        console.log(`   Stake Odds: ${opportunity.stakeOdds} | Polymarket Odds: ${opportunity.polymarketOdds}`);
        console.log(`   Difference: ${opportunity.difference} (${opportunity.percentageDiff}%)`);

        // Place bets on both platforms in parallel
        const [stakeResult, polymarketResult] = await Promise.all([
            this.placeBetOnStake(opportunity),
            this.placeBetOnPolymarket(opportunity)
        ]);

        const betRecord = {
            opportunity: {
                timestamp: opportunity.timestamp,
                match: opportunity.match,
                selection: opportunity.selection,
                stakeOdds: opportunity.stakeOdds,
                polymarketOdds: opportunity.polymarketOdds,
                difference: opportunity.difference,
                percentageDiff: opportunity.percentageDiff
            },
            bets: {
                stake: stakeResult,
                polymarket: polymarketResult
            },
            totalStaked: this.betAmount * 2,
            potentialProfit: parseFloat((
                (this.betAmount * opportunity.stakeOdds) + 
                (this.betAmount * opportunity.polymarketOdds) - 
                (this.betAmount * 2)
            ).toFixed(2))
        };

        await this.saveBetRecord(betRecord);
        
        console.log(`\n📊 BET SUMMARY:`);
        console.log(`   Total Staked: $${betRecord.totalStaked}`);
        console.log(`   Potential Profit: $${betRecord.potentialProfit}`);
        console.log(`   Saved to: placed_bets.json\n`);

        return betRecord;
    }

    async saveBetRecord(betRecord) {
        try {
            let existingBets = [];
            try {
                const content = await fs.readFile(BETS_FILE, 'utf-8');
                existingBets = JSON.parse(content);
                if (!Array.isArray(existingBets)) {
                    existingBets = [];
                }
            } catch (e) {
                // File doesn't exist yet, start with empty array
            }

            existingBets.push(betRecord);
            await fs.writeFile(BETS_FILE, JSON.stringify(existingBets, null, 2));
            
        } catch (error) {
            console.error('Error saving bet record:', error.message);
        }
    }

    async getBetHistory() {
        try {
            const content = await fs.readFile(BETS_FILE, 'utf-8');
            return JSON.parse(content);
        } catch (e) {
            return [];
        }
    }

    async getBetStats() {
        const history = await this.getBetHistory();
        
        const stats = {
            totalBets: history.length,
            totalStaked: history.reduce((sum, bet) => sum + bet.totalStaked, 0),
            totalPotentialProfit: history.reduce((sum, bet) => sum + bet.potentialProfit, 0),
            stakeBets: {
                placed: history.filter(b => b.bets.stake.status === 'placed').length,
                failed: history.filter(b => b.bets.stake.status === 'failed').length,
                errors: history.filter(b => b.bets.stake.status === 'error').length,
                oddsChanged: history.filter(b => b.bets.stake.oddsChanged === true).length,
                suspended: history.filter(b => b.bets.stake.suspended === true).length
            },
            polymarketBets: {
                placed: history.filter(b => b.bets.polymarket.status === 'placed').length,
                failed: history.filter(b => b.bets.polymarket.status === 'failed').length,
                errors: history.filter(b => b.bets.polymarket.status === 'error').length
            }
        };

        return stats;
    }

    async cleanup() {
        if (this.stakeBettingClient) {
            console.log('[BetManager] Cerrando cliente de Stake...');
            await this.stakeBettingClient.close();
            this.stakeBettingClient = null;
        }
        if (this.polymarketBettingClient) {
            console.log('[BetManager] Limpiando cliente de Polymarket...');
            this.polymarketBettingClient = null;
        }
    }
}

export default BetManager;
