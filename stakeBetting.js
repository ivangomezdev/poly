import { chromium } from 'playwright';
import fs from 'fs/promises';
import path from 'path';

const SESSION_TOKEN = process.env.SESSION_TOKEN || '';
const SESSION_INFO = JSON.parse(process.env.SESSION_INFO || '{}');
class StakeBettingClient {
    constructor() {
        this.browser = null;
        this.page = null;
        this.context = null;
        this.isInitialized = false;
        this.outcomeIdMap = new Map();
        this.fixtureMap = new Map();
        this.betsInProgress = new Map();
        this.graphqlInterceptorActive = false;
        this.lastBetResult = null;
        this.betResultPromise = null;
    }

    async initialize() {
        if (this.isInitialized) {
            console.log('[Stake] Ya inicializado, reutilizando sesión');
            return;
        }

        console.log('[Stake] 🚀 Iniciando navegador con Playwright...');
        
        this.browser = await chromium.launch({
            headless: false,
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--start-maximized',
                '--disable-blink-features=AutomationControlled'
            ]
        });

        this.context = await this.browser.newContext({
            viewport: null,
            userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36',
            locale: 'en-US',
            timezoneId: 'America/Mexico_City',
            permissions: ['geolocation', 'notifications']
        });

        await this.context.addInitScript(() => {
            Object.defineProperty(navigator, 'webdriver', { get: () => false });
            Object.defineProperty(navigator, 'platform', { get: () => 'Win32' });
            window.chrome = { runtime: {} };
        });

        this.page = await this.context.newPage();
        
        await this.setCookies();
        await this.navigateToSports();
        await this.setupGraphQLInterceptor();
        await this.setupDOMObserver();
        
        this.isInitialized = true;
        console.log('[Stake] ✅ Cliente inicializado correctamente');
    }

    async setCookies() {
        console.log('[Stake] 🍪 Estableciendo cookies de sesión...');
        const cookies = [
            { name: 'session', value: SESSION_TOKEN, domain: '.stake.com', path: '/' },
            { name: 'session_info', value: SESSION_INFO, domain: '.stake.com', path: '/' },
            { name: 'locale', value: 'en', domain: '.stake.com', path: '/' },
            { name: 'oddsFormat', value: 'decimal', domain: '.stake.com', path: '/' }
        ];
        await this.context.addCookies(cookies);
    }

    async navigateToSports() {
        console.log('[Stake] 🌐 Navegando a la página de deportes en vivo...');
        
        try {
            await this.page.goto('https://stake.com/sports/live/soccer', {
                waitUntil: 'load',
                timeout: 90000
            });

            await this.simulateHumanBehavior();

            const title = await this.page.title();
            if (title.includes('Just a moment') || title.includes('Checking your browser')) {
                console.warn('[Stake] ⚠️ Cloudflare detectado, esperando...');
                await this.page.waitForTimeout(5000);
            }

            await this.page.waitForTimeout(3000);
            console.log('[Stake] ✅ Página cargada correctamente');
        } catch (err) {
            console.error('[Stake] ❌ Error al cargar la página:', err.message);
            throw err;
        }
    }

    async simulateHumanBehavior() {
        await this.page.mouse.move(Math.random() * 500, Math.random() * 500);
        await this.page.evaluate(() => window.scrollBy(0, 200));
        await this.page.waitForTimeout(200);
    }

    async setupGraphQLInterceptor() {
        if (this.graphqlInterceptorActive) return;
        
        console.log('[Stake] 🔍 Configurando interceptor GraphQL...');
        
        await this.page.route('**/_api/graphql', async (route) => {
            const request = route.request();
            const postData = request.postData();
            
            if (postData) {
                try {
                    const body = JSON.parse(postData);
                    
                    if (body.query && body.query.includes('sportBet')) {
                        const response = await route.fetch();
                        const responseBody = await response.json();
                        
                        this.lastBetResult = {
                            timestamp: Date.now(),
                            request: body,
                            response: responseBody,
                            success: !!(responseBody.data && responseBody.data.sportBet),
                            errors: responseBody.errors || []
                        };
                        
                        if (this.betResultPromise && this.betResultPromise.resolve) {
                            this.betResultPromise.resolve(this.lastBetResult);
                            this.betResultPromise = null;
                        }
                        
                        await route.fulfill({ response });
                        return;
                    }
                    
                    if (body.query && (
                        body.query.includes('fixture') || 
                        body.query.includes('outcome') ||
                        body.query.includes('market') ||
                        body.query.includes('sport')
                    )) {
                        const response = await route.fetch();
                        const responseBody = await response.json();
                        this.extractOutcomeMappings(responseBody);
                        await route.fulfill({ response });
                        return;
                    }
                } catch (e) {
                    // Continuar si ha error
                }
            }
            
            await route.continue();
        });
        
        this.graphqlInterceptorActive = true;
        console.log('[Stake] ✅ Interceptor GraphQL activado');
    }

    extractOutcomeMappings(graphqlResponse) {
        try {
            if (!graphqlResponse || !graphqlResponse.data) return;
            
            const processObject = (obj) => {
                if (!obj || typeof obj !== 'object') return;
                
                if (Array.isArray(obj)) {
                    obj.forEach(item => processObject(item));
                    return;
                }
                
                if (obj.id && (obj.name || obj.homeTeam || obj.awayTeam)) {
                    const fixtureId = obj.id;
                    if (!this.fixtureMap.has(fixtureId)) {
                        this.fixtureMap.set(fixtureId, {
                            id: fixtureId,
                            name: obj.name || `${obj.homeTeam?.name || ''} vs ${obj.awayTeam?.name || ''}`,
                            outcomes: []
                        });
                    }
                }
                
                if (obj.outcomes && Array.isArray(obj.outcomes)) {
                    obj.outcomes.forEach((outcome, idx) => {
                        if (outcome.id && outcome.name) {
                            this.outcomeIdMap.set(outcome.id, {
                                outcomeId: outcome.id,
                                name: outcome.name,
                                odds: outcome.odds || null,
                                fixtureId: obj.fixtureId || null,
                                position: idx,
                                marketName: obj.name || obj.marketName || null
                            });
                        }
                    });
                }
                
                for (const key in obj) {
                    if (obj.hasOwnProperty(key)) {
                        processObject(obj[key]);
                    }
                }
            };
            
            processObject(graphqlResponse.data);
        } catch (error) {
            // Silenciar errores
        }
    }

    async setupDOMObserver() {
        await this.page.evaluate(() => {
            if (window.__stakeOutcomeObserver) return;
            
            const observer = new MutationObserver(() => {
                window.__stakeDOMChanged = true;
            });
            
            observer.observe(document.body, {
                childList: true,
                subtree: true
            });
            
            window.__stakeOutcomeObserver = observer;
        });
        
        console.log('[Stake] ✅ Observer de DOM configurado');
    }

    async findAndClickOutcome(teamName, eventName, stakeOdds) {
        console.log(`[Stake] 🔍 Buscando outcome: ${teamName} en evento: ${eventName}`);
        
        const result = await this.page.evaluate(async ({ teamName, eventName, stakeOdds }) => {
            const normalizeTeamName = (name) => {
                const searchName = (name || '').toLowerCase().trim();
                return (searchName === 'empate' || searchName === 'tie') ? 'draw' : searchName;
            };
            
            const searchTeamName = normalizeTeamName(teamName);
            
            // Buscar fixture por nombre del evento
            const allFixtures = Array.from(document.querySelectorAll('[data-testid="fixture-preview"]'));
            let targetFixtures = [];
            
            if (eventName) {
                const eventParts = eventName.toLowerCase().split(' vs ');
                
                if (eventParts.length >= 2) {
                    const team1 = eventParts[0].trim();
                    const team2 = eventParts[1].trim();
                    
                    for (const fixture of allFixtures) {
                        const fixtureText = fixture.textContent?.toLowerCase() || '';
                        
                        if (fixtureText.includes(team1) && fixtureText.includes(team2)) {
                            targetFixtures.push(fixture);
                            break;
                        }
                    }
                }
                
                if (targetFixtures.length === 0) {
                    return {
                        success: false,
                        error: `No se encontró el fixture "${eventName}"`,
                        fixtureNotFound: true
                    };
                }
            } else {
                targetFixtures = allFixtures;
            }
            
            // Buscar outcome dentro de los fixtures
            for (const fixture of targetFixtures) {
                const outcomes = Array.from(fixture.querySelectorAll('[data-testid="fixture-outcome"]'));
                
                for (const outcome of outcomes) {
                    const outcomeText = outcome.textContent?.trim() || '';
                    const outcomeLower = outcomeText.toLowerCase();
                    
                    let teamNameMatch = false;
                    
                    if (searchTeamName === 'draw') {
                        teamNameMatch = outcomeLower.includes('draw') || 
                                       outcomeLower.startsWith('draw');
                    } else {
                        teamNameMatch = outcomeLower.includes(searchTeamName);
                    }
                    
                    if (teamNameMatch) {
                        // Verificar odds
                        const oddsMatch = outcomeText.match(/(\d+\.?\d*)$/);
                        const currentOdds = oddsMatch ? parseFloat(oddsMatch[1]) : null;
                        
                        if (currentOdds && stakeOdds) {
                            const oddsDiff = Math.abs(currentOdds - stakeOdds);
                            if (oddsDiff > 0.15) {
                                return {
                                    success: false,
                                    error: `Odds cambiaron: esperadas ${stakeOdds}, actuales ${currentOdds}`,
                                    oddsChanged: true,
                                    expectedOdds: stakeOdds,
                                    currentOdds: currentOdds
                                };
                            }
                        }
                        
                        // Verificar si está suspendido
                        const isSuspended = outcomeLower.includes('suspended') || 
                                          outcome.disabled === true;
                        
                        if (isSuspended) {
                            return {
                                success: false,
                                error: `Outcome suspendido: ${teamName}`,
                                suspended: true
                            };
                        }
                        
                        // Hacer scroll y click
                        outcome.scrollIntoView({ behavior: 'smooth', block: 'center' });
                        await new Promise(resolve => setTimeout(resolve, 400));
                        
                        outcome.click();
                        await new Promise(resolve => setTimeout(resolve, 500));
                        
                        return {
                            success: true,
                            foundText: outcomeText,
                            currentOdds: currentOdds
                        };
                    }
                }
            }
            
            return {
                success: false,
                error: `No se encontró el outcome: ${teamName}`,
                outcomeNotFound: true
            };
        }, { teamName, eventName, stakeOdds });
        
        return result;
    }

    async fillBetAmountAndPlaceBet(amount) {
        console.log(`[Stake] 💰 Llenando monto: ${amount}`);
        
        const result = await this.page.evaluate(async ({ amount }) => {
            // Buscar input de monto
            const amountInput = document.querySelector('input[type="number"], input[placeholder*="amount"], input[class*="amount"]');
            
            if (!amountInput) {
                return { success: false, error: 'Input de monto no encontrado' };
            }
            
            // Llenar input
            amountInput.value = '';
            amountInput.focus();
            await new Promise(resolve => setTimeout(resolve, 100));
            amountInput.value = amount.toString();
            amountInput.dispatchEvent(new Event('input', { bubbles: true }));
            amountInput.dispatchEvent(new Event('change', { bubbles: true }));
            await new Promise(resolve => setTimeout(resolve, 300));
            
            // Buscar botón Place Bet
            let placeBetButton = document.querySelector('button[data-testid="betSlip-place-bets-button"]');
            
            if (!placeBetButton) {
                const allButtons = Array.from(document.querySelectorAll('button'));
                for (const btn of allButtons) {
                    const text = btn.textContent?.toLowerCase() || '';
                    if (text.includes('place bet')) {
                        placeBetButton = btn;
                        break;
                    }
                }
            }
            
            if (!placeBetButton) {
                return { success: false, error: 'Botón Place Bet no encontrado', inputFilled: true };
            }
            
            // Esperar a que se active
            let attempts = 0;
            while (placeBetButton.disabled && attempts < 10) {
                await new Promise(resolve => setTimeout(resolve, 200));
                attempts++;
            }
            
            if (placeBetButton.disabled) {
                return { success: false, error: 'Botón Place Bet deshabilitado', inputFilled: true };
            }
            
            // Click
            placeBetButton.scrollIntoView({ behavior: 'smooth', block: 'center' });
            await new Promise(resolve => setTimeout(resolve, 300));
            placeBetButton.click();
            
            return { success: true, inputValue: amount };
        }, { amount });
        
        return result;
    }

    async verifyBetResult() {
        console.log('[Stake] 🔍 Verificando resultado de la apuesta...');
        
        await this.page.waitForTimeout(2000);
        
        const betResult = await this.page.evaluate(async () => {
            const result = {
                success: false,
                betSlipEmpty: false,
                oddsChanged: false,
                errorMessage: null
            };
            
            const betSlip = document.querySelector('[data-testid="bet-slip"]');
            
            if (betSlip) {
                const betSlipText = betSlip.textContent?.toLowerCase() || '';
                
                // Verificar rechazo por cambio de odds
                if (betSlipText.includes('bet rejected') && betSlipText.includes('odds changed')) {
                    result.errorMessage = 'Bet rejected. Odds changed.';
                    result.oddsChanged = true;
                    return result;
                }
                
                // Verificar ícono de éxito
                const checkIcon = betSlip.querySelector('svg[data-ds-icon="Check"]');
                if (checkIcon) {
                    result.success = true;
                    return result;
                }
                
                // Verificar si el bet slip está vacío
                const outcomes = betSlip.querySelectorAll('[class*="outcome"]');
                result.betSlipEmpty = outcomes.length === 0;
                
                if (result.betSlipEmpty && !betSlipText.includes('error')) {
                    result.success = true;
                }
            }
            
            return result;
        });
        
        return betResult;
    }

    async placeBet(betData) {
        const { teamName, eventName, amount, stakeOdds } = betData;
        
        console.log(`\n[Stake] 🎯 Colocando apuesta:`);
        console.log(`   Evento: ${eventName}`);
        console.log(`   Selección: ${teamName}`);
        console.log(`   Odds: ${stakeOdds}`);
        console.log(`   Monto: $${amount}`);
        
        try {
            // Verificar que la página esté lista
            if (!this.isInitialized) {
                await this.initialize();
            }
            
            // Buscar y hacer click en el outcome
            const outcomeResult = await this.findAndClickOutcome(teamName, eventName, stakeOdds);
            
            if (!outcomeResult.success) {
                console.error(`[Stake] ❌ ${outcomeResult.error}`);
                return {
                    success: false,
                    error: outcomeResult.error,
                    oddsChanged: outcomeResult.oddsChanged || false,
                    suspended: outcomeResult.suspended || false
                };
            }
            
            console.log(`[Stake] ✅ Outcome encontrado y clickeado`);
            
            // Llenar monto y hacer click en Place Bet
            const fillResult = await this.fillBetAmountAndPlaceBet(amount);
            
            if (!fillResult.success) {
                console.error(`[Stake] ❌ ${fillResult.error}`);
                return {
                    success: false,
                    error: fillResult.error
                };
            }
            
            console.log(`[Stake] ✅ Monto llenado y botón clickeado`);
            
            // Verificar resultado
            const betResult = await this.verifyBetResult();
            
            if (betResult.oddsChanged) {
                console.error(`[Stake] ❌ ${betResult.errorMessage}`);
                return {
                    success: false,
                    error: betResult.errorMessage,
                    oddsChanged: true
                };
            }
            
            if (betResult.success) {
                console.log(`[Stake] ✅ Apuesta colocada exitosamente`);
                return {
                    success: true,
                    betId: `stake_${Date.now()}`,
                    amount: amount,
                    odds: stakeOdds,
                    potentialWin: parseFloat((amount * stakeOdds).toFixed(2))
                };
            }
            
            // Si no hay error pero tampoco éxito claro, asumir éxito
            console.log(`[Stake] ✅ Apuesta procesada (sin confirmación visual clara)`);
            return {
                success: true,
                betId: `stake_${Date.now()}`,
                amount: amount,
                odds: stakeOdds,
                potentialWin: parseFloat((amount * stakeOdds).toFixed(2)),
                note: 'Sin confirmación visual clara, pero sin errores'
            };
            
        } catch (error) {
            console.error(`[Stake] ❌ Error en placeBet:`, error.message);
            return {
                success: false,
                error: error.message
            };
        }
    }

    async close() {
        if (this.browser) {
            console.log('[Stake] 🔒 Cerrando navegador...');
            await this.browser.close();
            this.browser = null;
            this.page = null;
            this.context = null;
            this.isInitialized = false;
        }
    }
}

export default StakeBettingClient;
