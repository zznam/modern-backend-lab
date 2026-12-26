/**
 * Every change to the shared job queue is one Lua script, so no two replicas can interleave.
 *
 * KEYS[1] is a prefix. The scripts build other key names from it, which works on a single Redis
 * server but not on a cluster. All times come from the server's clock.
 *
 *   waiting    sorted set of job IDs by sequence
 *   running    sorted set of job IDs by the time their lease ends
 *   finished   sorted set of job IDs by the time they expire
 *   all        sorted set of every job ID by sequence
 *   served     sorted set of clients by the turn on which they were last served
 *   job:<id>   the job's fields
 *   key:<key>  the job ID that an Idempotency-Key created
 */
const LIBRARY = `
local base = KEYS[1]
local time = redis.call('TIME')
local now = time[1] * 1000 + math.floor(time[2] / 1000)
local waiting, running, finished, all, served = base .. 'waiting', base .. 'running', base .. 'finished', base .. 'all', base .. 'served'
local function jobKey(id) return base .. 'job:' .. id end

local function remove(id)
  local key = redis.call('HGET', jobKey(id), 'key')
  if key and key ~= '' and redis.call('GET', base .. 'key:' .. key) == id then redis.call('DEL', base .. 'key:' .. key) end
  redis.call('DEL', jobKey(id))
  redis.call('ZREM', all, id)
  redis.call('ZREM', finished, id)
end

local function evict()
  for _, id in ipairs(redis.call('ZRANGEBYSCORE', finished, '-inf', now)) do remove(id) end
end

local function finish(id, status, ttl)
  redis.call('HSET', jobKey(id), 'status', status, 'finishedAt', now)
  redis.call('HDEL', jobKey(id), 'notBefore')
  redis.call('ZREM', waiting, id)
  redis.call('ZREM', running, id)
  redis.call('ZADD', finished, now + ttl, id)
end

local function requeue(id, notBefore)
  redis.call('ZREM', running, id)
  redis.call('ZADD', waiting, redis.call('HGET', jobKey(id), 'sequence'), id)
  redis.call('HSET', jobKey(id), 'status', 'queued')
  if notBefore then redis.call('HSET', jobKey(id), 'notBefore', notBefore) end
end

-- The fence grows with every claim, so a worker whose job was given to another no longer matches.
local function owns(id, fence)
  local state = redis.call('HMGET', jobKey(id), 'status', 'fence')
  return state[1] == 'running' and state[2] == fence
end

-- Waiting jobs in the order they will start: the client served longest ago first, then the oldest job.
local function order()
  local jobs, turns, turn = {}, {}, 0
  for _, id in ipairs(redis.call('ZRANGE', waiting, 0, -1)) do
    local client = redis.call('HGET', jobKey(id), 'client')
    if not turns[client] then
      turns[client] = tonumber(redis.call('ZSCORE', served, client) or 0)
      turn = math.max(turn, turns[client])
    end
    jobs[#jobs + 1] = { id = id, client = client }
  end
  local result = {}
  while #jobs > 0 do
    local best = 1
    for index = 2, #jobs do if turns[jobs[index].client] < turns[jobs[best].client] then best = index end end
    local job = table.remove(jobs, best)
    turn = turn + 1
    turns[job.client] = turn
    result[#result + 1] = job
  end
  return result
end

local function positions()
  local result = {}
  for index, job in ipairs(order()) do result[job.id] = index end
  return result
end

local function view(id, position, withResult)
  local fields = redis.call('HMGET', jobKey(id), 'job', 'status', 'sequence', 'createdAt', 'attempts', 'notBefore', 'startedAt', 'finishedAt', 'progress', 'cache', 'error')
  if not fields[1] then return false end
  fields[12] = position or false
  fields[13] = withResult and redis.call('HGET', jobKey(id), 'result') or false
  return fields
end
`;

const script = (body: string) => LIBRARY + body;

export const SCRIPTS = {
  /** id, job, raw, client, fingerprint, key, free slots, max waiting, max waiting per client, max stored */
  submit: script(`
    evict()
    local id, key, free = ARGV[1], ARGV[6], tonumber(ARGV[7])
    if key ~= '' then
      local existing = redis.call('GET', base .. 'key:' .. key)
      if existing then
        if redis.call('HGET', jobKey(existing), 'fingerprint') ~= ARGV[5] then return { 'conflict' } end
        return { 'existing', view(existing, positions()[existing], true) }
      end
    end
    local count, own = 0, 0
    for _, other in ipairs(redis.call('ZRANGE', waiting, 0, -1)) do
      count = count + 1
      if redis.call('HGET', jobKey(other), 'client') == ARGV[4] then own = own + 1 end
    end
    -- Jobs that this replica can start at once do not count as waiting.
    if own >= tonumber(ARGV[9]) + free then return { 'client-full' } end
    if count >= tonumber(ARGV[8]) + free then return { 'full' } end
    while redis.call('ZCARD', all) >= tonumber(ARGV[10]) do
      local oldest = redis.call('ZRANGE', finished, 0, 0)[1]
      if not oldest then return { 'full' } end
      remove(oldest)
    end
    local sequence = redis.call('INCR', base .. 'sequence')
    redis.call('HSET', jobKey(id), 'job', ARGV[2], 'raw', ARGV[3], 'client', ARGV[4], 'fingerprint', ARGV[5], 'key', key,
      'status', 'queued', 'sequence', sequence, 'createdAt', now, 'attempts', 0, 'fence', 0, 'lost', 0)
    redis.call('ZADD', waiting, sequence, id)
    redis.call('ZADD', all, sequence, id)
    if key ~= '' then redis.call('SET', base .. 'key:' .. key, id) end
    return { 'created', view(id, positions()[id]) }`),

  /** lease ms, most lost workers, ttl ms, 1 to claim. Returns waiting count, jobs whose worker was lost, and the claimed job. */
  claim: script(`
    evict()
    local lost = {}
    for _, id in ipairs(redis.call('ZRANGEBYSCORE', running, '-inf', now)) do
      -- A job that keeps taking its worker down must not go round forever.
      if redis.call('HINCRBY', jobKey(id), 'lost', 1) > tonumber(ARGV[2]) then
        redis.call('HSET', jobKey(id), 'error', 'The worker stopped responding on every attempt')
        finish(id, 'failed', tonumber(ARGV[3]))
      else
        requeue(id)
      end
      lost[#lost + 1] = id
    end
    local claimed = false
    if ARGV[4] == '1' then
      for _, job in ipairs(order()) do
        local key = jobKey(job.id)
        if tonumber(redis.call('HGET', key, 'notBefore') or 0) <= now then
          redis.call('ZREM', waiting, job.id)
          redis.call('ZADD', running, now + ARGV[1], job.id)
          redis.call('ZADD', served, redis.call('INCR', base .. 'turn'), job.client)
          redis.call('ZREMRANGEBYRANK', served, 0, -1001)
          redis.call('HDEL', key, 'notBefore', 'progress')
          redis.call('HSET', key, 'status', 'running', 'startedAt', now)
          redis.call('HINCRBY', key, 'attempts', 1)
          claimed = { job.id, tostring(redis.call('HINCRBY', key, 'fence', 1)), redis.call('HGET', key, 'raw'), view(job.id) }
          break
        end
      end
    end
    local place, views = positions(), {}
    for index, id in ipairs(lost) do views[index] = view(id, place[id]) end
    return { redis.call('ZCARD', waiting), views, claimed }`),

  /** id, fence, lease ms, progress or ''. Returns 0 when the job is no longer this worker's. */
  renew: script(`
    if not owns(ARGV[1], ARGV[2]) then return 0 end
    redis.call('ZADD', running, now + ARGV[3], ARGV[1])
    if ARGV[4] ~= '' then redis.call('HSET', jobKey(ARGV[1]), 'progress', ARGV[4]) end
    return 1`),

  /** id, fence, status, ttl ms, result, cache, error, progress */
  finish: script(`
    if not owns(ARGV[1], ARGV[2]) then return false end
    for index, field in ipairs({ 'result', 'cache', 'error', 'progress' }) do
      if ARGV[index + 4] ~= '' then redis.call('HSET', jobKey(ARGV[1]), field, ARGV[index + 4]) end
    end
    finish(ARGV[1], ARGV[3], tonumber(ARGV[4]))
    return view(ARGV[1])`),

  /** id, fence. Puts back a job that did not really run, without counting the attempt. */
  release: script(`
    if not owns(ARGV[1], ARGV[2]) then return false end
    requeue(ARGV[1])
    redis.call('HINCRBY', jobKey(ARGV[1]), 'attempts', -1)
    redis.call('HDEL', jobKey(ARGV[1]), 'startedAt')
    return view(ARGV[1], positions()[ARGV[1]])`),

  /** id, fence, delay ms, max waiting, max waiting per client. Returns nothing when there is no room to wait. */
  retry: script(`
    if not owns(ARGV[1], ARGV[2]) then return false end
    local client, count, own = redis.call('HGET', jobKey(ARGV[1]), 'client'), 0, 0
    for _, other in ipairs(redis.call('ZRANGE', waiting, 0, -1)) do
      count = count + 1
      if redis.call('HGET', jobKey(other), 'client') == client then own = own + 1 end
    end
    if count >= tonumber(ARGV[4]) or own >= tonumber(ARGV[5]) then return false end
    requeue(ARGV[1], now + ARGV[3])
    return view(ARGV[1], positions()[ARGV[1]])`),

  /** id, ttl ms */
  cancel: script(`
    evict()
    local status = redis.call('HGET', jobKey(ARGV[1]), 'status')
    if not status then return { 'missing' } end
    if status ~= 'queued' and status ~= 'running' then return { 'finished' } end
    finish(ARGV[1], 'cancelled', tonumber(ARGV[2]))
    return { 'cancelled', view(ARGV[1]) }`),

  /** id */
  get: script(`
    evict()
    return view(ARGV[1], positions()[ARGV[1]], true)`),

  /** limit, cursor or '', status or '', experiment or '' */
  list: script(`
    evict()
    local limit, found, place = tonumber(ARGV[1]), {}, positions()
    for _, id in ipairs(redis.call('ZREVRANGEBYSCORE', all, ARGV[2] == '' and '+inf' or '(' .. ARGV[2], '-inf')) do
      local job = view(id, place[id])
      if job and (ARGV[3] == '' or job[2] == ARGV[3]) and (ARGV[4] == '' or cjson.decode(job[1]).experimentId == ARGV[4]) then
        found[#found + 1] = job
        if #found > limit then break end
      end
    end
    return found`),
} as const;
