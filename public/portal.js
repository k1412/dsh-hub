(() => {
  const grid = document.getElementById('node-grid')
  const refreshBtn = document.getElementById('refresh-btn')
  const statusLine = document.getElementById('status-line')
  if (!(grid instanceof HTMLElement) || !(refreshBtn instanceof HTMLButtonElement)) {
    return
  }

  const rootHost = grid.dataset.rootHost || window.location.host
  const rootProtocol = grid.dataset.rootProtocol || window.location.protocol

  function createChip(text) {
    const span = document.createElement('span')
    span.className = 'meta-chip'
    span.textContent = text
    return span
  }

  function renderNodes(nodes) {
    grid.replaceChildren()
    if (!Array.isArray(nodes) || nodes.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'empty-state'
      const h2 = document.createElement('h2')
      h2.textContent = 'No nodes configured'
      const p = document.createElement('p')
      p.textContent = 'Add nodes to your configuration file to connect to Tailscale DSH instances.'
      empty.append(h2, p)
      grid.append(empty)
      return
    }

    for (const node of nodes) {
      const card = document.createElement('a')
      card.className = 'node-card'
      card.href = `${rootProtocol}//${node.id}.${rootHost}`
      card.dataset.nodeId = node.id

      const top = document.createElement('div')
      top.className = 'node-card-top'

      const identity = document.createElement('div')
      const title = document.createElement('h2')
      title.className = 'node-name'
      title.textContent = node.name
      const sub = document.createElement('p')
      sub.className = 'node-id'
      sub.textContent = `${node.id}.${rootHost}`
      identity.append(title, sub)

      const badge = document.createElement('span')
      badge.className = node.online ? 'badge badge-online' : 'badge badge-offline'
      badge.textContent = node.online ? 'Online' : 'Offline'

      top.append(identity, badge)
      card.append(top)

      if (typeof node.description === 'string' && node.description.length > 0) {
        const desc = document.createElement('p')
        desc.className = 'node-desc'
        desc.textContent = node.description
        card.append(desc)
      }

      const meta = document.createElement('div')
      meta.className = 'node-meta'
      if (typeof node.httpStatus === 'number') {
        meta.append(createChip(`HTTP ${String(node.httpStatus)}`))
      } else if (typeof node.reason === 'string') {
        meta.append(createChip(node.reason))
      }
      if (typeof node.latencyMs === 'number') {
        meta.append(createChip(`${String(node.latencyMs)} ms`))
      }
      card.append(meta)

      grid.append(card)
    }
  }

  async function refreshNodes() {
    refreshBtn.disabled = true
    if (statusLine instanceof HTMLElement) {
      statusLine.textContent = 'Probing nodes...'
    }
    try {
      const response = await fetch('/api/nodes?refresh=1', {
        method: 'GET',
        headers: { accept: 'application/json' },
        cache: 'no-store',
      })
      if (!response.ok) {
        throw new Error(`HTTP ${String(response.status)}`)
      }
      const payload = await response.json()
      renderNodes(payload.nodes)
      if (statusLine instanceof HTMLElement) {
        const onlineCount = Array.isArray(payload.nodes)
          ? payload.nodes.filter((n) => n && n.online).length
          : 0
        const totalCount = Array.isArray(payload.nodes) ? payload.nodes.length : 0
        statusLine.textContent = `${String(onlineCount)} / ${String(totalCount)} nodes online · Updated ${new Date().toLocaleTimeString()}`
      }
    } catch (error) {
      if (statusLine instanceof HTMLElement) {
        statusLine.textContent = `Refresh failed (${error instanceof Error ? error.message : 'error'})`
      }
    } finally {
      refreshBtn.disabled = false
    }
  }

  refreshBtn.addEventListener('click', () => {
    void refreshNodes()
  })
})()
