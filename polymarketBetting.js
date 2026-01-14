import fetch from 'node-fetch';
import { ethers } from 'ethers';

// Polymarket Configuration
const POLYMARKET_CHAIN_ID = 137; // Polygon Mainnet
const POLYMARKET_API_URL = 'https://clob.polymarket.com';
const PRIVATE_KEY = '0xf3d6ba15afec35891f38eb3a6fe3043306e47faf12a7e3cbe67427d9aa1fe96f';

// Polygon RPC URL (for on-chain interactions if needed)
const POLYGON_RPC_URL = 'https://polygon-rpc.com';

class PolymarketBettingClient {
    constructor() {
        this.wallet = null;
        this.provider = null;
        this.apiKey = null;
        this.chainId = POLYMARKET_CHAIN_ID;
        this.isInitialized = false;
    }

    async initialize() {
        if (this.isInitialized) {
            console.log('[Polymarket] Ya inicializado');
            return;
        }

        console.log('[Polymarket] 🚀 Inicializando cliente...');
        console.log(`[Polymarket] Chain ID: ${this.chainId} (Polygon Mainnet)`);
        console.log(`[Polymarket] API URL: ${POLYMARKET_API_URL}`);
        
        try {
            // Crear provider de Polygon
            this.provider = new ethers.JsonRpcProvider(POLYGON_RPC_URL, {
                chainId: this.chainId,
                name: 'polygon'
            });
            
            // Crear wallet desde private key y conectar al provider
            this.wallet = new ethers.Wallet(PRIVATE_KEY, this.provider);
            console.log(`[Polymarket] ✅ Wallet creada: ${this.wallet.address}`);
            console.log(`[Polymarket] ✅ Conectada a Polygon Mainnet (Chain ID: ${this.chainId})`);
            
            // Derivar API key del wallet
            await this.deriveApiKey();
            
            this.isInitialized = true;
            console.log('[Polymarket] ✅ Cliente inicializado correctamente');
        } catch (error) {
            console.error('[Polymarket] ❌ Error inicializando:', error.message);
            throw error;
        }
    }

    async deriveApiKey() {
        try {
            // Polymarket usa el address del wallet como identificador
            this.apiKey = this.wallet.address;
            console.log(`[Polymarket] API Key derivada: ${this.apiKey}`);
        } catch (error) {
            console.error('[Polymarket] Error derivando API key:', error.message);
            throw error;
        }
    }

    async signMessage(message) {
        try {
            const signature = await this.wallet.signMessage(message);
            return signature;
        } catch (error) {
            console.error('[Polymarket] Error firmando mensaje:', error.message);
            throw error;
        }
    }

    async getApiCredentials() {
        // Crear timestamp y firma para autenticación
        const timestamp = Date.now().toString();
        const message = `Polymarket API Authentication: ${timestamp}`;
        const signature = await this.signMessage(message);
        
        return {
            address: this.wallet.address,
            timestamp: timestamp,
            signature: signature
        };
    }

    async makeAuthenticatedRequest(endpoint, method = 'GET', body = null) {
        try {
            const credentials = await this.getApiCredentials();
            
            const headers = {
                'Content-Type': 'application/json',
                'POLY-ADDRESS': credentials.address,
                'POLY-SIGNATURE': credentials.signature,
                'POLY-TIMESTAMP': credentials.timestamp,
                'POLY-CHAIN-ID': this.chainId.toString()
            };

            const options = {
                method: method,
                headers: headers
            };

            if (body && (method === 'POST' || method === 'PUT')) {
                options.body = JSON.stringify(body);
            }

            const response = await fetch(`${POLYMARKET_API_URL}${endpoint}`, options);
            
            if (!response.ok) {
                const errorText = await response.text();
                throw new Error(`API Error ${response.status}: ${errorText}`);
            }

            return await response.json();
        } catch (error) {
            console.error(`[Polymarket] Error en request a ${endpoint}:`, error.message);
            throw error;
        }
    }

    async getMarketInfo(tokenId) {
        try {
            console.log(`[Polymarket] 📊 Obteniendo info del market: ${tokenId}`);
            const response = await this.makeAuthenticatedRequest(`/markets/${tokenId}`);
            return response;
        } catch (error) {
            console.error('[Polymarket] Error obteniendo market info:', error.message);
            return null;
        }
    }

    async getOrderBook(tokenId) {
        try {
            const response = await this.makeAuthenticatedRequest(`/book?token_id=${tokenId}`);
            return response;
        } catch (error) {
            console.error('[Polymarket] Error obteniendo order book:', error.message);
            return null;
        }
    }

    async createOrder(orderData) {
        try {
            console.log('[Polymarket] 📝 Creando orden...');
            
            // Firmar la orden
            const orderMessage = JSON.stringify(orderData);
            const signature = await this.signMessage(orderMessage);
            
            const signedOrder = {
                ...orderData,
                signature: signature,
                maker: this.wallet.address
            };

            const response = await this.makeAuthenticatedRequest('/order', 'POST', signedOrder);
            return response;
        } catch (error) {
            console.error('[Polymarket] Error creando orden:', error.message);
            throw error;
        }
    }

    async placeBet(betData) {
        const { marketId, amount, odds, side = 'BUY' } = betData;
        
        console.log(`\n[Polymarket] 🎯 Colocando apuesta:`);
        console.log(`   Market ID: ${marketId}`);
        console.log(`   Amount: $${amount}`);
        console.log(`   Odds: ${odds}`);
        console.log(`   Side: ${side}`);

        try {
            // Inicializar si no está inicializado
            if (!this.isInitialized) {
                await this.initialize();
            }

            // Obtener información del market
            const marketInfo = await this.getMarketInfo(marketId);
            if (!marketInfo) {
                throw new Error('No se pudo obtener información del market');
            }

            // Convertir odds a precio (probability)
            // En Polymarket: price = 1 / odds (aproximadamente)
            // Pero realmente es la probabilidad implícita
            const price = (1 / odds).toFixed(4);
            
            console.log(`[Polymarket] 💱 Precio calculado: ${price}`);

            // Crear orden
            const orderData = {
                token_id: marketId,
                price: price,
                size: amount.toString(),
                side: side,
                type: 'GTC', // Good Till Cancelled
                timestamp: Date.now()
            };

            console.log('[Polymarket] 📤 Enviando orden...');
            const orderResponse = await this.createOrder(orderData);

            if (orderResponse && orderResponse.order_id) {
                console.log(`[Polymarket] ✅ Orden creada exitosamente: ${orderResponse.order_id}`);
                return {
                    success: true,
                    orderId: orderResponse.order_id,
                    marketId: marketId,
                    amount: amount,
                    odds: odds,
                    price: price,
                    potentialWin: parseFloat((amount * odds).toFixed(2)),
                    response: orderResponse
                };
            } else {
                throw new Error('Respuesta de orden inválida');
            }

        } catch (error) {
            console.error(`[Polymarket] ❌ Error colocando apuesta:`, error.message);
            return {
                success: false,
                error: error.message,
                marketId: marketId,
                amount: amount,
                odds: odds
            };
        }
    }

    async getBalance() {
        try {
            const response = await this.makeAuthenticatedRequest('/balance');
            return response;
        } catch (error) {
            console.error('[Polymarket] Error obteniendo balance:', error.message);
            return null;
        }
    }

    async getOpenOrders() {
        try {
            const response = await this.makeAuthenticatedRequest('/orders');
            return response;
        } catch (error) {
            console.error('[Polymarket] Error obteniendo órdenes:', error.message);
            return null;
        }
    }

    async cancelOrder(orderId) {
        try {
            console.log(`[Polymarket] 🚫 Cancelando orden: ${orderId}`);
            const response = await this.makeAuthenticatedRequest(`/order/${orderId}`, 'DELETE');
            return response;
        } catch (error) {
            console.error('[Polymarket] Error cancelando orden:', error.message);
            return null;
        }
    }
}

export default PolymarketBettingClient;
