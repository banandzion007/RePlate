import { useEffect, useState } from 'react'
import { MapContainer, TileLayer, CircleMarker, Polyline, Tooltip } from 'react-leaflet'
import { supabase } from './supabaseClient'
import { AREAS, FOOD_TYPES } from './areas'

/* ---------- helpers ---------- */

// Loads data, then reloads whenever any listed table changes (Supabase Realtime).
// A 20s poll is the safety net if a realtime event is missed.
function useLive(load, tables, deps = []) {
  const [data, setData] = useState([])
  useEffect(() => {
    let alive = true
    const run = async () => { const d = await load(); if (alive) setData(d) }
    run()
    const ch = supabase.channel('live-' + tables.join('-') + '-' + Math.random())
    tables.forEach((t) => ch.on('postgres_changes', { event: '*', schema: 'public', table: t }, run))
    ch.subscribe()
    const poll = setInterval(run, 20000)
    return () => { alive = false; clearInterval(poll); supabase.removeChannel(ch) }
    // eslint-disable-next-line
  }, deps)
  return data
}

function useTick(ms = 30000) {            // re-render so countdowns stay fresh
  const [, set] = useState(0)
  useEffect(() => { const t = setInterval(() => set((n) => n + 1), ms); return () => clearInterval(t) }, [ms])
}

const timeLeft = (iso) => {
  const mins = Math.round((new Date(iso) - Date.now()) / 60000)
  if (mins <= 0) return 'expired'
  return mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m left` : `${mins}m left`
}
const hhmm = (iso) => new Date(iso).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })
const fmtMin = (mins) => (mins <= 0 ? '0m' : mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`)
const minsLeft = (iso) => Math.max(0, Math.round((new Date(iso) - Date.now()) / 60000))
// same safe-hold limits as the database function safe_hours()
const SAFE_HOURS = { cooked_meals: 4, dairy: 6, bakery: 12, beverages: 12, raw_vegetables: 24, fruits: 24, packaged: 48, other: 6 }
const rpc = async (name, args) => { const { error } = await supabase.rpc(name, args); if (error) alert(error.message) }
const mapsDir = (lat, lng) => `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}&travelmode=driving`
const mapsPin = (lat, lng) => `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`

const ROLE_LABEL = { donor: 'I have surplus food', receiver: 'We need food', volunteer: 'I can deliver' }

const STATUS = {
  proposed: 'Waiting for reply', accepted: 'Accepted', picked_up: 'On the way',
  delivered: 'Delivered', rejected: 'Declined', cancelled: 'Cancelled', expired: 'Expired',
}

/* ---------- auth ---------- */

function Auth() {
  const [mode, setMode] = useState('login')
  const [f, setF] = useState({ role: 'donor', org_name: '', phone: '', email: '', password: '' })
  const [err, setErr] = useState('')
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value })

  const submit = async (e) => {
    e.preventDefault(); setErr('')
    if (mode === 'login') {
      const { error } = await supabase.auth.signInWithPassword({ email: f.email, password: f.password })
      if (error) setErr(error.message)
    } else {
      const { error } = await supabase.auth.signUp({
        email: f.email, password: f.password,
        options: { data: { role: f.role, org_name: f.org_name, phone: f.phone } },
      })
      if (error) setErr(error.message)
    }
  }

  return (
    <main className="auth">
      <section className="auth-pitch">
        <h1>Good food in Bangalore should end up on a plate.</h1>
        <p>Restaurants, hostels and event kitchens list what is left over. Nearby shelters and NGOs see it the moment it is posted, nearest first.</p>
      </section>
      <form className="panel" onSubmit={submit}>
        <h2>{mode === 'login' ? 'Log in' : 'Create your account'}</h2>
        {mode === 'signup' && (<>
          <div className="seg">
            {['donor', 'receiver', 'volunteer'].map((r) => (
              <button type="button" key={r} className={f.role === r ? 'on' : ''} onClick={() => setF({ ...f, role: r })}>
                {ROLE_LABEL[r]}
              </button>))}
          </div>
          <label>{f.role === 'volunteer' ? 'Your name' : 'Organization name'}<input required value={f.org_name} onChange={set('org_name')} /></label>
          <label>Phone<input required value={f.phone} onChange={set('phone')} /></label>
        </>)}
        <label>Email<input type="email" required value={f.email} onChange={set('email')} /></label>
        <label>Password<input type="password" minLength={6} required value={f.password} onChange={set('password')} /></label>
        {err && <p className="error">{err}</p>}
        <button className="primary">{mode === 'login' ? 'Log in' : 'Sign up'}</button>
        <button type="button" className="link" onClick={() => setMode(mode === 'login' ? 'signup' : 'login')}>
          {mode === 'login' ? 'New here? Create an account' : 'Have an account? Log in'}
        </button>
      </form>
    </main>
  )
}

/* ---------- location setup (first thing after signup) ---------- */

function nearestArea(lat, lng) {
  let best = 'Bangalore', min = Infinity
  for (const [name, [a, b]] of Object.entries(AREAS)) {
    const d = (a - lat) ** 2 + (b - lng) ** 2
    if (d < min) { min = d; best = name }
  }
  return best
}

function LocationSetup({ profile, onDone, onCancel }) {
  const [pos, setPos] = useState(profile.location_set ? [profile.latitude, profile.longitude] : null)
  const [address, setAddress] = useState(profile.address || '')
  const [msg, setMsg] = useState('')

  const locate = () => {
    if (!navigator.geolocation) return setMsg('This browser does not support location. Choose your area below.')
    setMsg('Finding your location...')
    navigator.geolocation.getCurrentPosition(async ({ coords: { latitude, longitude } }) => {
      if (latitude < 12.75 || latitude > 13.25 || longitude < 77.35 || longitude > 77.85)
        return setMsg('You appear to be outside Bangalore. RePlate works only in Bangalore for now.')
      setPos([latitude, longitude]); setMsg('')
      try {   // turn the GPS point into a readable address (OpenStreetMap Nominatim)
        const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${latitude}&lon=${longitude}`)
        const j = await r.json()
        if (j.display_name) setAddress(j.display_name)
      } catch { /* the person can type the address */ }
    }, () => setMsg('Location is blocked. Click the lock icon in the address bar, allow location, then try again.'),
    { enableHighAccuracy: true, timeout: 15000 })
  }

  const save = async () => {
    const { error } = await supabase.rpc('set_my_location', {
      p_lat: pos[0], p_lng: pos[1], p_address: address, p_area: nearestArea(pos[0], pos[1]) })
    if (error) setMsg(error.message); else onDone()
  }

  return (
    <main className="panel setup">
      <h2>Set your location first</h2>
      <p className="muted">
        {profile.role === 'donor' ? 'Receivers will use this as the pickup point for your food.'
          : profile.role === 'volunteer' ? 'We use this to show delivery jobs near you.' : 'We use this to show the nearest food first.'}
        {' '}All distances are calculated from it.</p>
      <button className="primary" onClick={locate}>Use my current location</button>
      <label>Or choose your area
        <select value="" onChange={(e) => e.target.value && setPos(AREAS[e.target.value])}>
          <option value="">Select an area</option>{Object.keys(AREAS).map((a) => <option key={a}>{a}</option>)}</select></label>
      {msg && <p className="error">{msg}</p>}
      {pos && <>
        <p className="muted">Location found near <b>{nearestArea(pos[0], pos[1])}</b> · <a href={mapsPin(pos[0], pos[1])} target="_blank" rel="noreferrer">check on Google Maps</a></p>
        <label>Your address (edit if needed)<input value={address} onChange={(e) => setAddress(e.target.value)} placeholder="Building, street, landmark" /></label>
        <button className="primary" disabled={!address.trim()} onClick={save}>Save location</button></>}
      {onCancel && <button className="link" onClick={onCancel}>Cancel</button>}
    </main>
  )
}

/* ---------- notifications ---------- */

function Bell({ userId }) {
  const [open, setOpen] = useState(false)
  const [toast, setToast] = useState(null)
  const list = useLive(async () => (await supabase.from('notifications').select('*')
    .order('created_at', { ascending: false }).limit(20)).data || [], ['notifications'])
  const unread = list.filter((n) => !n.is_read).length

  useEffect(() => {
    if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission()
    const ch = supabase.channel('toast-' + userId)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'notifications', filter: `user_id=eq.${userId}` },
        (p) => {
          setToast(p.new.message); setTimeout(() => setToast(null), 7000)
          if ('Notification' in window && Notification.permission === 'granted') new Notification('RePlate', { body: p.new.message })
        }).subscribe()
    return () => supabase.removeChannel(ch)
  }, [userId])

  const toggle = async () => {
    setOpen(!open)
    if (!open && unread) await supabase.from('notifications').update({ is_read: true }).eq('is_read', false)
  }

  return (
    <div className="bell">
      <button className="light-btn" onClick={toggle}>Notifications{unread > 0 && <span className="count">{unread}</span>}</button>
      {open && <div className="bellbox">
        {list.length === 0 && <p className="muted">Nothing yet.</p>}
        {list.map((n) => <p key={n.id} className={n.is_read ? '' : 'new'}>{n.message}<small>{new Date(n.created_at).toLocaleString('en-IN')}</small></p>)}
      </div>}
      {toast && <div className="toast" role="status">{toast}</div>}
    </div>
  )
}

/* ---------- shared: match card + map ---------- */

function RouteMap({ m }) {
  const a = [m.pickup_lat, m.pickup_lng], b = [m.drop_lat, m.drop_lng]
  return (
    <MapContainer bounds={[a, b]} boundsOptions={{ padding: [50, 50] }} style={{ height: 240 }} scrollWheelZoom={false}>
      <TileLayer attribution="&copy; OpenStreetMap contributors" url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png" />
      <Polyline positions={[a, b]} pathOptions={{ color: '#1E7B5E', dashArray: '6 8' }} />
      <CircleMarker center={a} radius={10} pathOptions={{ color: '#1E7B5E', fillOpacity: 0.9 }}><Tooltip permanent>Pickup</Tooltip></CircleMarker>
      <CircleMarker center={b} radius={10} pathOptions={{ color: '#D5412B', fillOpacity: 0.9 }}><Tooltip permanent>Drop</Tooltip></CircleMarker>
    </MapContainer>
  )
}

function Why({ r }) {
  if (!r || r.feasible === false || r.total == null) return null
  return (
    <details className="why">
      <summary>Why this match: {Math.round(r.total)}/100</summary>
      <ul>
        <li><b>{r.distance_pts}/40</b> Distance: {r.distance_km} km between pickup and drop</li>
        <li><b>{r.quantity_pts}/30</b> Quantity fit: {r.quantity_fit_pct}%</li>
        <li><b>{r.time_pts}/30</b> Pickup window overlap: {r.overlap_pct}%</li>
        <li><b>Safe</b> Trip takes about {r.travel_min} min and the food stays safe for {fmtMin(r.safe_min_left)}</li>
      </ul>
    </details>
  )
}

function MatchCard({ m }) {
  const donor = m.my_side === 'donor'
  const respond = m.status === 'proposed' && m.proposed_by !== m.my_side   // the other side proposed, I answer
  const waiting = m.status === 'proposed' && m.proposed_by === m.my_side
  const byVolunteer = m.delivery === 'assigned'                            // a volunteer handles pickup and delivery
  const go = (s) => rpc('update_match_status', { p_match_id: m.match_id, p_new: s })
  const label = m.status === 'proposed' ? (respond ? 'Needs your reply' : 'Waiting for reply') : STATUS[m.status]
  const dest = donor ? [m.drop_lat, m.drop_lng] : [m.pickup_lat, m.pickup_lng]
  return (
    <article className="card">
      <header><h3>{m.title}</h3><span className={`badge ${m.status}`}>{label}</span></header>
      <p>{m.quantity} {m.unit}{m.people ? ` for ${m.people} people` : ''} · {donor ? 'Receiver' : 'Donor'}: <b>{m.other_name}</b> ({m.other_area}) · {m.distance_km} km apart</p>
      <Why r={m.reasons} />
      {m.revealed ? (
        <div className="reveal">
          <p><b>Pickup address:</b> {m.pickup_address}</p>
          <p><b>Drop address:</b> {m.drop_address}</p>
          {m.other_phone && <p><b>Call {m.other_name}:</b> <a href={`tel:${m.other_phone}`}>{m.other_phone}</a></p>}
          {m.volunteer_name && <p><b>Volunteer:</b> {m.volunteer_name}{m.volunteer_phone && <> · <a href={`tel:${m.volunteer_phone}`}>{m.volunteer_phone}</a></>}</p>}
          {m.delivery === 'requested' && m.status === 'accepted' && <p className="muted">Looking for a nearby volunteer to deliver this...</p>}
          <a className="btn" href={mapsDir(dest[0], dest[1])} target="_blank" rel="noreferrer">
            {donor ? 'Open receiver location in Google Maps' : 'Get directions to pickup in Google Maps'}</a>
          <RouteMap m={m} />
        </div>
      ) : (
        m.status === 'proposed' && <p className="muted">Exact address and phone are shared once the request is accepted.</p>
      )}
      <div className="actions">
        {respond && <>
          <button className="primary" onClick={() => go('accepted')}>{donor ? 'Accept and share location' : 'Accept offer'}</button>
          <button className="ghost" onClick={() => go('rejected')}>Decline</button></>}
        {waiting && <button className="ghost" onClick={() => go('cancelled')}>Cancel request</button>}
        {m.status === 'accepted' && m.delivery === 'self' &&
          <button className="ghost" onClick={() => rpc('request_volunteer', { p_match_id: m.match_id })}>Request a volunteer to deliver</button>}
        {m.status === 'accepted' && !byVolunteer && <button className="primary" onClick={() => go('picked_up')}>Mark picked up</button>}
        {m.status === 'picked_up' && !donor && !byVolunteer && <button className="primary" onClick={() => go('delivered')}>Mark delivered</button>}
        {m.status === 'accepted' && <button className="ghost" onClick={() => go('cancelled')}>Cancel</button>}
      </div>
    </article>
  )
}

const loadMatches = async () => (await supabase.rpc('my_matches')).data || []

/* ---------- receiver ---------- */

function Receiver({ profile }) {
  useTick()
  const [radius, setRadius] = useState(25)
  const [qty, setQty] = useState({})
  const [people, setPeople] = useState({})
  const [need, setNeed] = useState({ title: '', food_type: 'cooked_meals', people: 50, quantity: 50, hours: 4, notes: '' })
  const setN = (k) => (e) => setNeed({ ...need, [k]: e.target.value })
  // distance is calculated inside SQL from my saved location
  const feed = useLive(async () => {
    const { data } = await supabase.rpc('nearby_donations', { p_radius_km: radius })
    return data || []
  }, ['donations'], [radius])
  const matches = useLive(loadMatches, ['matches'])
  const needs = useLive(async () => (await supabase.from('demands').select('*').eq('receiver_id', profile.id)
    .eq('from_feed', false).order('created_at', { ascending: false })).data || [], ['demands', 'matches'])

  const request = (d) => {
    const p = +(people[d.donation_id] || 0)
    const q = +(qty[d.donation_id] || (p ? Math.min(p, d.quantity_remaining) : d.quantity_remaining))
    rpc('request_food', { p_donation_id: d.donation_id, p_quantity: q, p_beneficiaries: p || null })
  }
  const postNeed = async (e) => {
    e.preventDefault()
    const { error } = await supabase.from('demands').insert({
      receiver_id: profile.id, title: need.title, food_type: need.food_type, quantity_needed: +need.quantity,
      beneficiaries: +need.people, window_start: new Date().toISOString(),
      window_end: new Date(Date.now() + need.hours * 3600e3).toISOString(),
      max_distance_km: 25, notes: need.notes,
    })
    if (error) alert(error.message); else setNeed({ ...need, title: '', notes: '' })
  }

  return (
    <div className="two-col">
      <section>
        <div className="section-head">
          <h2><span className="live"><i />Live</span> Food near {profile.area}</h2>
          <select value={radius} onChange={(e) => setRadius(+e.target.value)}>
            {[5, 10, 25, 50].map((r) => <option key={r} value={r}>within {r} km</option>)}
          </select>
        </div>
        {feed.length === 0 && <p className="empty">Nothing listed nearby right now. New listings will appear here on their own.</p>}
        {feed.map((d) => (
          <article className="card feed" key={d.donation_id}>
            <div className="dist"><b>{d.distance_km}</b><span>km away</span></div>
            <div className="body">
              <h3>{d.title} <small>{d.is_veg ? 'Veg' : 'Non-veg'}</small></h3>
              <p>{d.quantity_remaining} {d.unit} · {FOOD_TYPES[d.food_type]} · {d.donor_name}, {d.area}</p>
              <p className="muted">Pickup {hhmm(d.pickup_start)} to {hhmm(d.pickup_end)}{d.handling_notes && <> · {d.handling_notes}</>}</p>
              {d.reachable !== false
                ? <p className="safe ok">Safe for {fmtMin(minsLeft(d.expires_at))} · you can reach it in about {d.travel_min} min</p>
                : <p className="safe bad">Not safe to deliver: about {d.travel_min} min away, but safe for only {fmtMin(minsLeft(d.expires_at))}</p>}
              <div className="actions">
                <input type="number" min="1" placeholder="People to feed" value={people[d.donation_id] || ''}
                  onChange={(e) => setPeople({ ...people, [d.donation_id]: e.target.value })} />
                <input type="number" min="1" max={d.quantity_remaining} placeholder={`Qty (max ${d.quantity_remaining})`}
                  value={qty[d.donation_id] || ''} onChange={(e) => setQty({ ...qty, [d.donation_id]: e.target.value })} />
                <button className="primary" disabled={d.reachable === false} onClick={() => request(d)}>Request this food</button>
              </div>
            </div>
          </article>))}
      </section>
      <section>
        <form className="panel" onSubmit={postNeed}>
          <h2>Ask for food</h2>
          <p className="muted">Donors near you see this instantly and can offer food.</p>
          <label>What do you need?<input required value={need.title} onChange={setN('title')} placeholder="Lunch for children's home" /></label>
          <div className="row">
            <label>Type<select value={need.food_type} onChange={setN('food_type')}>
              {Object.entries(FOOD_TYPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
            <label>People to feed<input type="number" min="1" required value={need.people} onChange={setN('people')} /></label>
          </div>
          <div className="row">
            <label>Quantity needed<input type="number" min="1" required value={need.quantity} onChange={setN('quantity')} /></label>
            <label>Needed within (hours)<input type="number" min="1" max="24" value={need.hours} onChange={setN('hours')} /></label>
          </div>
          <label>Notes<input value={need.notes} onChange={setN('notes')} placeholder="Vegetarian only" /></label>
          <button className="primary">Post request</button>
        </form>
        {needs.length > 0 && <h2>Your open requests</h2>}
        {needs.map((d) => (
          <article className="card" key={d.id}>
            <header><h3>{d.title}</h3><span className={`badge ${d.status}`}>{d.status.replace('_', ' ')}</span></header>
            <p>{d.quantity_remaining} of {d.quantity_needed} still needed · {d.beneficiaries} people · <span className="warn">{timeLeft(d.window_end)}</span></p>
            {['open', 'partially_fulfilled'].includes(d.status) &&
              <div className="actions"><button className="ghost" onClick={() => rpc('cancel_listing', { p_kind: 'demand', p_id: d.id })}>Cancel request</button></div>}
          </article>))}
        <h2>Your matches</h2>
        {matches.length === 0 && <p className="empty">Requests and offers show here with live status.</p>}
        {matches.map((m) => <MatchCard key={m.match_id} m={m} />)}
      </section>
    </div>
  )
}

/* ---------- donor ---------- */

function NeedCard({ d, mine }) {
  const options = mine.filter((x) => x.food_type === d.food_type && x.status === 'available' && x.quantity_remaining > 0)
  const [pick, setPick] = useState('')
  const [q, setQ] = useState('')
  const [why, setWhy] = useState(null)
  const chosen = options.find((x) => x.id === pick) || options[0]
  const chosenId = chosen ? chosen.id : null

  // ask the database to explain (and safety-check) this pairing before the donor offers
  useEffect(() => {
    if (!chosenId) { setWhy(null); return }
    let alive = true
    supabase.rpc('explain_match', { p_donation_id: chosenId, p_demand_id: d.demand_id })
      .then(({ data }) => { if (alive) setWhy(data) })
    return () => { alive = false }
  }, [chosenId, d.demand_id])
  const blocked = why && why.feasible === false

  return (
    <article className="card feed">
      <div className="dist"><b>{d.distance_km}</b><span>km away</span></div>
      <div className="body">
        <h3>{d.title}</h3>
        <p>{d.receiver_name}, {d.area} · needs {d.quantity_remaining}{d.beneficiaries ? ` for ${d.beneficiaries} people` : ''}</p>
        <p className="muted">{FOOD_TYPES[d.food_type]} · <span className="warn">{timeLeft(d.window_end)}</span>{d.notes && <> · {d.notes}</>}</p>
        {chosen ? (
          <>
            <div className="actions">
              <select value={chosen.id} onChange={(e) => setPick(e.target.value)}>
                {options.map((o) => <option key={o.id} value={o.id}>{o.title} ({o.quantity_remaining} left)</option>)}</select>
              <input type="number" min="1" placeholder="Qty" value={q} onChange={(e) => setQ(e.target.value)} />
              <button className="primary" disabled={blocked} onClick={() => rpc('create_match', {
                p_donation_id: chosen.id, p_demand_id: d.demand_id,
                p_quantity: +(q || Math.min(d.quantity_remaining, chosen.quantity_remaining)) })}>Offer my food</button>
            </div>
            {blocked && <p className="safe bad">Cannot offer this food here: {why.reason}</p>}
            <Why r={why} />
          </>
        ) : <p className="muted">Post a matching {FOOD_TYPES[d.food_type].toLowerCase()} donation to offer food here.</p>}
      </div>
    </article>
  )
}

// One donation, shared fairly across up to 5 nearby requests (proposals; each receiver still accepts)
function SplitButton({ d }) {
  const [res, setRes] = useState(null)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const run = async () => {
    setBusy(true); setErr(''); setRes(null)
    const { data, error } = await supabase.rpc('smart_split', { p_donation_id: d.id })
    setBusy(false)
    if (error) setErr(error.message); else setRes(data || [])
  }
  return (
    <div className="split">
      <button className="primary" disabled={busy} onClick={run}>{busy ? 'Splitting...' : 'Smart split across nearby requests'}</button>
      <p className="muted">Shares the food by need (50%), waiting time (30%) and closeness (20%).</p>
      {err && <p className="error">{err}</p>}
      {res && <>
        <p><b>Proposals sent to {res.length} {res.length === 1 ? 'organization' : 'organizations'}:</b></p>
        {res.map((r) => (
          <p key={r.out_demand_id}>{r.out_quantity} {d.unit} to <b>{r.out_receiver}</b> · {r.out_km} km · priority {r.out_priority}/100</p>))}
        <p className="muted">They appear under Requests for your food until each one accepts.</p>
      </>}
    </div>
  )
}

function Donor({ profile }) {
  useTick()
  const [f, setF] = useState({ title: '', food_type: 'cooked_meals', is_veg: true, quantity: 20, unit: 'packets', hours: 4, handling_notes: '' })
  const set = (k) => (e) => setF({ ...f, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value })
  const mine = useLive(async () => (await supabase.from('donations').select('*').eq('donor_id', profile.id).order('created_at', { ascending: false })).data || [],
    ['donations', 'matches'])
  const matches = useLive(loadMatches, ['matches'])
  const needs = useLive(async () => {
    const { data } = await supabase.rpc('nearby_demands', { p_radius_km: 30 })
    return data || []
  }, ['demands'])

  // pickup location comes from the donor's saved location (stamped by the database)
  const post = async (e) => {
    e.preventDefault()
    const end = new Date(Date.now() + Math.min(+f.hours, SAFE_HOURS[f.food_type]) * 3600e3)   // the database enforces the same limit
    const { error } = await supabase.from('donations').insert({
      donor_id: profile.id, title: f.title, food_type: f.food_type, is_veg: f.is_veg, quantity: +f.quantity, unit: f.unit,
      expires_at: end.toISOString(), pickup_start: new Date().toISOString(), pickup_end: new Date(end - 30 * 60e3).toISOString(),
      handling_notes: f.handling_notes,
    })
    if (error) alert(error.message); else setF({ ...f, title: '', handling_notes: '' })
  }

  return (
    <div className="two-col">
      <section>
        <form className="panel" onSubmit={post}>
          <h2>List surplus food</h2>
          <label>What food is it?<input required value={f.title} onChange={set('title')} placeholder="Veg biryani" /></label>
          <div className="row">
            <label>Type<select value={f.food_type} onChange={set('food_type')}>
              {Object.entries(FOOD_TYPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
            <label className="check"><input type="checkbox" checked={f.is_veg} onChange={set('is_veg')} />Vegetarian</label>
          </div>
          <div className="row">
            <label>Quantity<input type="number" min="1" required value={f.quantity} onChange={set('quantity')} /></label>
            <label>Unit<input value={f.unit} onChange={set('unit')} /></label>
            <label>Safe for (hours, max {SAFE_HOURS[f.food_type]})<input type="number" min="1" max={SAFE_HOURS[f.food_type]} value={f.hours} onChange={set('hours')} /></label>
          </div>
          <p className="muted">Pickup from: <b>{profile.address}</b> ({profile.area}) · <a href={mapsPin(profile.latitude, profile.longitude)} target="_blank" rel="noreferrer">view on Google Maps</a></p>
          <label>Handling notes<input value={f.handling_notes} onChange={set('handling_notes')} placeholder="Keep covered, eat within 4 hours" /></label>
          <button className="primary">Post donation</button>
          <button type="button" className="link" onClick={() => rpc('seed_demo_donations')}>Add 6 demo listings across Bangalore</button>
        </form>
        <h2>Your listings</h2>
        {mine.length === 0 && <p className="empty">Post your first donation above.</p>}
        {mine.map((d) => (
          <article className="card" key={d.id}>
            <header><h3>{d.title}</h3><span className={`badge ${d.status}`}>{d.status}</span></header>
            <p>{d.quantity_remaining} of {d.quantity} {d.unit} left · {d.area} · <span className="warn">{timeLeft(d.expires_at)}</span></p>
            <p><a href={mapsPin(d.latitude, d.longitude)} target="_blank" rel="noreferrer">View pickup spot on Google Maps</a></p>
            {d.status === 'available' && d.quantity_remaining > 1 && <SplitButton d={d} />}
            {['available', 'allocated'].includes(d.status) &&
              <div className="actions"><button className="ghost" onClick={() => rpc('cancel_listing', { p_kind: 'donation', p_id: d.id })}>Cancel listing</button></div>}
          </article>))}
      </section>
      <section>
        <h2><span className="live"><i />Live</span> Requests for your food</h2>
        {matches.length === 0 && <p className="empty">When a nearby organization requests your food, it appears here instantly.</p>}
        {matches.map((m) => <MatchCard key={m.match_id} m={m} />)}
        <h2><span className="live"><i />Live</span> People who need food near you</h2>
        {needs.length === 0 && <p className="empty">No open food requests nearby right now.</p>}
        {needs.map((d) => <NeedCard key={d.demand_id} d={d} mine={mine} />)}
      </section>
    </div>
  )
}

/* ---------- volunteer ---------- */

function Volunteer() {
  useTick()
  const [radius, setRadius] = useState(15)
  const [bump, setBump] = useState(0)          // reload right after an action instead of waiting for realtime
  const open = useLive(async () => (await supabase.rpc('open_deliveries', { p_radius_km: radius })).data || [],
    ['matches', 'notifications'], [radius, bump])
  const mine = useLive(async () => (await supabase.rpc('my_deliveries')).data || [], ['matches'], [bump])
  const act = async (name, args) => { await rpc(name, args); setBump((b) => b + 1) }

  return (
    <div className="two-col">
      <section>
        <div className="section-head">
          <h2><span className="live"><i />Live</span> Deliveries near you</h2>
          <select value={radius} onChange={(e) => setRadius(+e.target.value)}>
            {[5, 10, 15, 30].map((r) => <option key={r} value={r}>within {r} km</option>)}
          </select>
        </div>
        {open.length === 0 && <p className="empty">No delivery requests nearby right now. New ones appear here and in your notifications.</p>}
        {open.map((d) => (
          <article className="card feed" key={d.match_id}>
            <div className="dist"><b>{d.to_pickup_km}</b><span>km to pickup</span></div>
            <div className="body">
              <h3>{d.title}</h3>
              <p>{d.quantity} {d.unit}{d.people ? ` for ${d.people} people` : ''}</p>
              <p>{d.donor_name}, {d.pickup_area} to {d.receiver_name}, {d.drop_area}</p>
              <p className="muted">Trip {d.trip_km} km · food safe for another {fmtMin(d.safe_min_left)}</p>
              <div className="actions"><button className="primary" onClick={() => act('claim_delivery', { p_match_id: d.match_id })}>Accept this delivery</button></div>
            </div>
          </article>))}
      </section>
      <section>
        <h2>My deliveries</h2>
        {mine.length === 0 && <p className="empty">Deliveries you accept show here with addresses, phone numbers and directions.</p>}
        {mine.map((m) => (
          <article className="card" key={m.match_id}>
            <header><h3>{m.title}</h3><span className={`badge ${m.status}`}>{STATUS[m.status]}</span></header>
            <p>{m.quantity} {m.unit}{m.people ? ` for ${m.people} people` : ''}</p>
            <div className="reveal">
              <p><b>Pickup:</b> {m.donor_name}, {m.pickup_address}</p>
              <p><b>Call donor:</b> <a href={`tel:${m.donor_phone}`}>{m.donor_phone}</a></p>
              <p><b>Drop:</b> {m.receiver_name}, {m.drop_address}</p>
              <p><b>Call receiver:</b> <a href={`tel:${m.receiver_phone}`}>{m.receiver_phone}</a></p>
              <a className="btn" href={mapsDir(m.pickup_lat, m.pickup_lng)} target="_blank" rel="noreferrer">Directions to pickup</a>{' '}
              <a className="btn" href={mapsDir(m.drop_lat, m.drop_lng)} target="_blank" rel="noreferrer">Directions to drop</a>
              <RouteMap m={m} />
            </div>
            <div className="actions">
              {m.status === 'accepted' && <button className="primary" onClick={() => act('volunteer_set_status', { p_match_id: m.match_id, p_new: 'picked_up' })}>Mark picked up</button>}
              {m.status === 'picked_up' && <button className="primary" onClick={() => act('volunteer_set_status', { p_match_id: m.match_id, p_new: 'delivered' })}>Mark delivered</button>}
            </div>
          </article>))}
      </section>
    </div>
  )
}

/* ---------- shell ---------- */

export default function App() {
  const [session, setSession] = useState(null)
  const [ready, setReady] = useState(false)
  const [profile, setProfile] = useState(null)
  const [editLoc, setEditLoc] = useState(false)
  const stats = useLive(async () => (await supabase.rpc('impact_stats')).data || {}, ['matches'])

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => { setSession(data.session); setReady(true) })
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_e, s) => setSession(s))
    return () => subscription.unsubscribe()
  }, [])

  const loadProfile = () => session && supabase.from('profiles').select('*').eq('id', session.user.id).single().then(({ data }) => setProfile(data))
  useEffect(() => { if (!session) setProfile(null); else loadProfile() }, [session])

  if (!ready) return null
  if (!session) return <Auth />
  if (!profile) return <p className="empty">Loading your profile...</p>
  if (!profile.location_set || editLoc)
    return <LocationSetup profile={profile} onCancel={profile.location_set ? () => setEditLoc(false) : null}
      onDone={async () => { await loadProfile(); setEditLoc(false) }} />

  return (
    <>
      <header className="top">
        <div className="brand">RePlate <span>Bangalore</span></div>
        <div className="stat"><b>{stats.meals_delivered ?? 0}</b> meals delivered · <b>{stats.volunteer_trips ?? 0}</b> by volunteers · <b>{stats.active_donations ?? 0}</b> available now</div>
        <div className="who">
          <Bell userId={profile.id} />
          {profile.org_name} ({profile.role}) · {profile.area}
          <button className="link light" onClick={() => setEditLoc(true)}>Change location</button>
          <button className="link light" onClick={() => supabase.auth.signOut()}>Sign out</button></div>
      </header>
      <main className="page">
        {profile.role === 'donor' ? <Donor profile={profile} />
          : profile.role === 'volunteer' ? <Volunteer />
          : <Receiver profile={profile} />}
      </main>
    </>
  )
}