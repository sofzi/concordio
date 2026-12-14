"""Pydantic request and response schemas for Sherex API."""

from typing import Literal, Optional
from pydantic import BaseModel, Field


class RegisterRequest(BaseModel):
    username: str = Field(..., min_length=2, max_length=32, pattern=r"^[a-zA-Z0-9_.-]+$")
    display_name: Optional[str] = Field(None, max_length=40)
    email: str = Field(..., min_length=5, max_length=120)
    password: str = Field(..., min_length=8, max_length=72)


class LoginRequest(BaseModel):
    login: str = Field(..., min_length=2, max_length=120)
    password: str = Field(..., min_length=1, max_length=72)


class ProfileUpdateRequest(BaseModel):
    display_name: Optional[str] = Field(None, min_length=1, max_length=40)
    status: Optional[Literal["online", "idle", "dnd", "invisible"]] = None
    custom_status: Optional[str] = Field(None, max_length=80)
    avatar_color: Optional[str] = Field(None, max_length=16)
    avatar_url: Optional[str] = Field(None, max_length=300)


class ServerUpdateRequest(BaseModel):
    name: Optional[str] = Field(None, min_length=1, max_length=60)
    icon_color: Optional[str] = Field(None, max_length=16)
    icon_url: Optional[str] = Field(None, max_length=300)


class FriendRequestCreate(BaseModel):
    username: str = Field(..., min_length=2, max_length=32)


class ServerCreateRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=60)
    icon_color: Optional[str] = Field("#5865F2", max_length=16)


class ServerJoinRequest(BaseModel):
    invite_code: str = Field(..., min_length=3, max_length=24)


class ChannelCreateRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=60)
    type: Literal["text", "voice"] = "text"


class ChannelUpdateRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=60)


class MemberRoleUpdateRequest(BaseModel):
    role: Optional[Literal["admin", "member"]] = None
    role_name: Optional[str] = Field(None, max_length=32)
    role_color: Optional[str] = Field(None, max_length=16)


class TransferOwnerRequest(BaseModel):
    new_owner_id: str = Field(..., min_length=1, max_length=64)


class MessageCreateRequest(BaseModel):
    content: str = Field("", max_length=4000)
    attachment_url: Optional[str] = Field("", max_length=300)
    attachment_name: Optional[str] = Field("", max_length=180)
    reply_to_id: Optional[str] = Field("", max_length=64)


class MessageUpdateRequest(BaseModel):
    content: str = Field(..., min_length=1, max_length=4000)


class ReactionToggleRequest(BaseModel):
    emoji: str = Field(..., min_length=1, max_length=16)
