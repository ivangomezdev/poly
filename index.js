import fetch from 'node-fetch';
import fs from 'fs';

const GAMMA_API = 'https://gamma-api.polymarket.com';

async function getSportsLeagues() {
  const res = await fetch(`${GAMMA_API}/sports`);
  return res.json();
}

async function getLiveEvents(seriesId) {
  // tag_id=100639 filtra solo apuestas de partidos (no futures)
  const url = `${GAMMA_API}/events?series_id=${seriesId}&tag_id=100639&active=true&closed=false&order=startTime&ascending=true&limit=100`;
  const res = await fetch(url);
  return res.json();
}

function getTodayDateString() {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return today;
}

function getTomorrowDateString() {
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(0, 0, 0, 0);
  return tomorrow;
}

function extractDateFromSlug(slug) {
  const dateMatch = slug.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (!dateMatch) return null;
  const [_, year, month, day] = dateMatch;
  return new Date(parseInt(year), parseInt(month) - 1, parseInt(day));
}

function isMatchEvent(event) {
  const title = (event.title || '').toLowerCase();
  const markets = event.markets || [];
  
  // Verificar que sea un partido (tiene "vs" o formato equipo vs equipo)
  const hasVs = title.includes(' vs ') || title.includes(' v ');
  
  // Si tiene 3 markes o tiene draw
  const has3WayMarket = markets.length === 3 || 
    markets.some(m => (m.groupItemTitle || '').toLowerCase() === 'draw');
  
  return hasVs || has3WayMarket;
}

function parseSoccerMatch(event) {
  const markets = event.markets || [];
  if (markets.length < 2) return null;

  // Filtrar por activo
  const activeMarkets = markets
    .filter(m => !m.closed && m.active !== false)
    .map(m => {
      const prices = JSON.parse(m.outcomePrices || '[]');
      const yesPrice = parseFloat(prices[0]) || 0;
      const name = (m.groupItemTitle || '').trim();
      const isDraw = name.toLowerCase() === 'draw' || 
                     name.toLowerCase().startsWith('draw (') ||
                     name.toLowerCase().includes('draw');
      return {
        name: name,
        odds: parseFloat((1 / yesPrice).toFixed(2)),
        probability: `${(yesPrice * 100).toFixed(1)}%`,
        isDraw: isDraw && !name.includes(' vs ')
      };
    })
    .filter(m => m.odds > 1);

  if (activeMarkets.length < 2) return null;

  // draw aparte y equipos tambien 
  const draw = activeMarkets.find(m => m.isDraw);
  const teams = activeMarkets.filter(m => !m.isDraw);

  if (teams.length < 2) return null;

  // Ordenar equipos por odds
  teams.sort((a, b) => b.odds - a.odds);

  return {
    eventId: event.id,
    title: event.title,
    slug: event.slug,
    startTime: event.startDate || event.endDate,
    team1: {
      name: teams[0].name,
      odds: teams[0].odds,
      probability: teams[0].probability
    },
    draw: draw ? {
      name: 'Draw',
      odds: draw.odds,
      probability: draw.probability
    } : null,
    team2: {
      name: teams[1].name,
      odds: teams[1].odds,
      probability: teams[1].probability
    }
  };
}

async function main() {
  console.log('⚽ Fetching Polymarket LIVE Soccer Events...\n');

  try {
    const sports = await getSportsLeagues();
    
    // Buscar ligas de soccer específicamente
    const soccerLeagues = sports.filter(s => {
      const sport = (s.sport || '').toLowerCase();
      return sport.includes('socc') || 
             sport.includes('epl') ||
             sport.includes('lal') ||
 
             sport.includes('sea') ||
             sport.includes('arg') ||
             sport.includes('bun') ||
             sport.includes('fl1') ||
             sport.includes('aus') ||
             sport.includes('ucl') ||
             sport.includes('uel') ||
             sport.includes('mls') ||
             
             sport.includes('mex') ||
             sport.includes('ere') ||
             sport.includes('bra') ||
             sport.includes('ssc') ||
             sport.includes('den') ||
             sport.includes('cdr') ||
             sport.includes('rus') ||
             sport.includes('acn') ||
             sport.includes('lib') ||
             sport.includes('dfb') ||
             sport.includes('spl') 
    });

    console.log(`Found ${soccerLeagues.length} soccer leagues:`);
    soccerLeagues.forEach(l => console.log(`  - ${l.sport} (series: ${l.series})`));

    const today = getTodayDateString();
    const tomorrow = getTomorrowDateString();

    // Hacer todas las peticiones en paralelo
    const leaguePromises = soccerLeagues
      .filter(league => league.series)
      .map(async (league) => {
        try {
          const events = await getLiveEvents(league.series);
          if (Array.isArray(events)) {
            const matches = events
              .filter(isMatchEvent)
              .filter(e => {
                const matchDate = extractDateFromSlug(e.slug || '');
                return matchDate && (matchDate.getTime() === today.getTime() || matchDate.getTime() === tomorrow.getTime());
              })
              .map(parseSoccerMatch)
              .filter(m => m !== null);
            
            if (matches.length > 0) {
              console.log(`  ✓ ${league.sport}: ${matches.length} live matches`);
              return matches;
            }
          }
          return [];
        } catch (e) {
          return [];
        }
      });

    const results = await Promise.all(leaguePromises);
    const allMatches = results.flat();

    const output = {
      timestamp: new Date().toISOString(),
      source: 'Polymarket',
      totalMatches: allMatches.length,
      matches: allMatches
    };

    fs.writeFileSync('soccer_live.json', JSON.stringify(output, null, 2));
    
    console.log(`\n✅ Saved ${allMatches.length} matches to soccer_live.json`);
    console.log(JSON.stringify(output, null, 2));

  } catch (error) {
    console.error('❌ Error:', error.message);
  }
}

main();
