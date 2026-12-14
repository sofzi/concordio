"""WebSocket connection, presence, and voice/WebRTC signaling manager."""

import asyncio
from collections import defaultdict
import json
from typing import Any, Dict, Iterable, List, Optional, Set, Tuple
from fastapi import WebSocket


class ConnectionManager:
    """Manages active WebSocket clients, online presence, and voice rooms."""

    def __init__(self) -> None:
        self.user_sockets: Dict[str, Set[WebSocket]] = defaultdict(set)
        # channel_id -> { user_id -> participant dict }
        self.voice_rooms: Dict[str, Dict[str, dict]] = defaultdict(dict)
        # user_id -> channel_id
        self.user_voice_channel: Dict[str, str] = {}

    async def connect(self, user_id: str, websocket: WebSocket) -> bool:
        """Accept a WebSocket and return True if user transitioned offline -> online."""
        await websocket.accept()
        was_online = len(self.user_sockets[user_id]) > 0
        self.user_sockets[user_id].add(websocket)
        return not was_online

    def disconnect(self, user_id: str, websocket: WebSocket) -> bool:
        """Remove a WebSocket and return True if user transitioned online -> offline."""
        sockets = self.user_sockets.get(user_id)
        if not sockets:
            return False
        sockets.discard(websocket)
        if not sockets:
            self.user_sockets.pop(user_id, None)
            return True
        return False

    def is_online(self, user_id: str) -> bool:
        """Check whether a user currently has at least one active WebSocket."""
        return len(self.user_sockets.get(user_id, ())) > 0

    def online_user_ids(self) -> List[str]:
        """Return all currently connected user IDs."""
        return list(self.user_sockets.keys())

    async def _send_raw(self, user_id: str, ws: WebSocket, payload_text: str) -> None:
        try:
            await asyncio.wait_for(ws.send_text(payload_text), timeout=3.0)
        except Exception:
            self.disconnect(user_id, ws)

    async def send_to_user(self, user_id: str, event: dict) -> None:
        """Send a JSON event to all active sockets of a single user."""
        sockets = list(self.user_sockets.get(user_id, ()))
        if not sockets:
            return
        payload_text = json.dumps(event)
        if len(sockets) == 1:
            await self._send_raw(user_id, sockets[0], payload_text)
        else:
            await asyncio.gather(*(self._send_raw(user_id, ws, payload_text) for ws in sockets))

    async def broadcast_to_users(self, user_ids: Iterable[str], event: dict) -> None:
        """Send a JSON event to a specific set of user IDs concurrently."""
        payload_text = json.dumps(event)
        tasks = [
            self._send_raw(uid, ws, payload_text)
            for uid in set(user_ids)
            for ws in list(self.user_sockets.get(uid, ()))
        ]
        if tasks:
            await asyncio.gather(*tasks)

    async def broadcast_all(self, event: dict) -> None:
        """Send a JSON event to every connected user concurrently."""
        payload_text = json.dumps(event)
        tasks = [
            self._send_raw(uid, ws, payload_text)
            for uid, socks in list(self.user_sockets.items())
            for ws in list(socks)
        ]
        if tasks:
            await asyncio.gather(*tasks)

    def join_voice(
        self,
        channel_id: str,
        user: dict,
        muted: bool = False,
        deafened: bool = False,
    ) -> Tuple[Optional[str], List[dict]]:
        """Move a user into a voice channel and return (previous_channel_id, participants)."""
        prev_channel = self.user_voice_channel.get(user["id"])
        if prev_channel and prev_channel != channel_id:
            self.voice_rooms[prev_channel].pop(user["id"], None)
            if not self.voice_rooms[prev_channel]:
                self.voice_rooms.pop(prev_channel, None)

        participant = {
            "user_id": user["id"],
            "username": user["username"],
            "display_name": user["display_name"],
            "avatar_color": user["avatar_color"],
            "muted": muted,
            "deafened": deafened,
            "screen_sharing": False,
            "camera_on": False,
            "speaking": False,
        }
        self.voice_rooms[channel_id][user["id"]] = participant
        self.user_voice_channel[user["id"]] = channel_id
        return prev_channel, list(self.voice_rooms[channel_id].values())

    def leave_voice(self, user_id: str) -> Tuple[Optional[str], List[dict]]:
        """Remove a user from any voice channel they are currently in."""
        channel_id = self.user_voice_channel.pop(user_id, None)
        if not channel_id:
            return None, []
        self.voice_rooms[channel_id].pop(user_id, None)
        participants = list(self.voice_rooms[channel_id].values())
        if not participants:
            self.voice_rooms.pop(channel_id, None)
        return channel_id, participants

    def update_voice_state(self, user_id: str, **updates: Any) -> Tuple[Optional[str], List[dict]]:
        """Update mute/deafen/screen_sharing/speaking state for a user in voice."""
        channel_id = self.user_voice_channel.get(user_id)
        if not channel_id or user_id not in self.voice_rooms.get(channel_id, {}):
            return None, []
        participant = self.voice_rooms[channel_id][user_id]
        for key in ("muted", "deafened", "screen_sharing", "camera_on", "speaking"):
            if key in updates and updates[key] is not None:
                participant[key] = bool(updates[key])
        return channel_id, list(self.voice_rooms[channel_id].values())

    def get_voice_participants(self, channel_id: str) -> List[dict]:
        """Return list of participants in a voice channel."""
        return list(self.voice_rooms.get(channel_id, {}).values())

    def get_voice_map(self, channel_ids: Iterable[str]) -> Dict[str, List[dict]]:
        """Return a mapping of channel_id -> participants for the given channels."""
        return {
            cid: list(self.voice_rooms.get(cid, {}).values())
            for cid in channel_ids
            if self.voice_rooms.get(cid)
        }


manager = ConnectionManager()
