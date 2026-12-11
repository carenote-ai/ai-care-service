"""Three ultra-lightweight (<1.5 MB) CPU/edge fall detection architectures.
All accept (B, T, 110) float32 (default T=90 for 3s @ 30fps) and output (fall_logit [B], type_logits [B, 4]).
"""
import torch
import torch.nn as nn
import torch.nn.functional as F


class DepthwiseSeparableBlock(nn.Module):
    def __init__(self, channels: int, kernel_size: int = 5, dilation: int = 1, dropout: float = 0.15):
        super().__init__()
        pad = (kernel_size - 1) * dilation // 2
        self.dw = nn.Conv1d(channels, channels, kernel_size, padding=pad, dilation=dilation, groups=channels, bias=False)
        self.bn1 = nn.BatchNorm1d(channels)
        self.pw = nn.Conv1d(channels, channels, 1, bias=False)
        self.bn2 = nn.BatchNorm1d(channels)
        self.se = nn.Sequential(
            nn.AdaptiveAvgPool1d(1),
            nn.Conv1d(channels, channels // 4, 1),
            nn.SiLU(),
            nn.Conv1d(channels // 4, channels, 1),
            nn.Sigmoid(),
        )
        self.drop = nn.Dropout(dropout)

    def forward(self, x):
        h = F.silu(self.bn1(self.dw(x)))
        h = self.bn2(self.pw(h))
        h = h * self.se(h)
        h = self.drop(h)
        return F.silu(x + h)


class DepthwiseMSTCN(nn.Module):
    """Pure 1D-CNN (100% native ONNX/TFLite/CoreML acceleration, <1ms CPU)."""
    def __init__(self, in_dim: int = 110, hidden: int = 96, dropout: float = 0.2, window_frames: int = 90):
        super().__init__()
        self.window_frames = window_frames
        self.stem = nn.Sequential(
            nn.Conv1d(in_dim, hidden, kernel_size=3, stride=2, padding=1, bias=False),  # T -> (T+1)//2
            nn.BatchNorm1d(hidden),
            nn.SiLU(),
        )
        self.blocks = nn.Sequential(
            DepthwiseSeparableBlock(hidden, kernel_size=5, dilation=1, dropout=dropout),
            DepthwiseSeparableBlock(hidden, kernel_size=5, dilation=2, dropout=dropout),
            DepthwiseSeparableBlock(hidden, kernel_size=5, dilation=4, dropout=dropout),
            DepthwiseSeparableBlock(hidden, kernel_size=5, dilation=8, dropout=dropout),
        )
        self.head_norm = nn.LayerNorm(hidden * 2)
        self.drop = nn.Dropout(dropout)
        self.fall_head = nn.Linear(hidden * 2, 1)
        self.type_head = nn.Linear(hidden * 2, 4)

    def forward(self, x):
        # x: (B, T, F)
        h = x.transpose(1, 2)  # (B, F, T)
        h = self.stem(h)
        h = self.blocks(h)
        avg_p = h.mean(dim=-1)
        max_p = h.amax(dim=-1)
        feat = self.drop(self.head_norm(torch.cat([avg_p, max_p], dim=-1)))
        return self.fall_head(feat).squeeze(-1), self.type_head(feat)


class TinyTemporalTransformer(nn.Module):
    """Lightweight Temporal Transformer (Conv stem T->(T+1)//2 tokens + 3 encoder layers, <1MB)."""
    def __init__(self, in_dim: int = 110, d_model: int = 64, nhead: int = 4, num_layers: int = 3, dropout: float = 0.15, window_frames: int = 90):
        super().__init__()
        self.window_frames = window_frames
        seq_len = (window_frames + 1) // 2
        self.stem = nn.Sequential(
            nn.Conv1d(in_dim, d_model, kernel_size=5, stride=2, padding=2, bias=False),  # T -> (T+1)//2
            nn.BatchNorm1d(d_model),
            nn.GELU(),
            nn.Conv1d(d_model, d_model, kernel_size=3, stride=1, padding=1, groups=d_model, bias=False),
            nn.Conv1d(d_model, d_model, kernel_size=1, bias=False),
            nn.BatchNorm1d(d_model),
            nn.GELU(),
        )
        self.pos_emb = nn.Parameter(torch.zeros(1, seq_len, d_model))
        nn.init.trunc_normal_(self.pos_emb, std=0.02)
        enc_layer = nn.TransformerEncoderLayer(
            d_model=d_model,
            nhead=nhead,
            dim_feedforward=d_model * 2,
            dropout=dropout,
            activation="gelu",
            batch_first=True,
            norm_first=True,
        )
        self.encoder = nn.TransformerEncoder(enc_layer, num_layers=num_layers, enable_nested_tensor=False)
        self.norm = nn.LayerNorm(d_model)
        self.attn_pool = nn.Linear(d_model, 1)
        self.drop = nn.Dropout(dropout)
        self.fall_head = nn.Linear(d_model * 2, 1)
        self.type_head = nn.Linear(d_model * 2, 4)

    def forward(self, x):
        # x: (B, 90, F)
        h = self.stem(x.transpose(1, 2)).transpose(1, 2)  # (B, 45, d_model)
        h = h + self.pos_emb[:, :h.size(1), :]
        h = self.norm(self.encoder(h))
        w = torch.softmax(self.attn_pool(h), dim=1)
        attn_p = (h * w).sum(dim=1)
        max_p = h.amax(dim=1)
        feat = self.drop(torch.cat([attn_p, max_p], dim=-1))
        return self.fall_head(feat).squeeze(-1), self.type_head(feat)


class LightCNNGRU(nn.Module):
    """Lightweight Conv1D stem + 2-layer unidirectional GRU + attention pooling (~0.8MB)."""
    def __init__(self, in_dim: int = 110, hidden: int = 80, dropout: float = 0.2, window_frames: int = 90):
        super().__init__()
        self.window_frames = window_frames
        self.stem = nn.Sequential(
            nn.Conv1d(in_dim, hidden, kernel_size=5, stride=2, padding=2, bias=False),  # T -> (T+1)//2
            nn.BatchNorm1d(hidden),
            nn.SiLU(),
            DepthwiseSeparableBlock(hidden, kernel_size=3, dilation=1, dropout=dropout),
        )
        self.gru = nn.GRU(hidden, hidden, num_layers=2, batch_first=True, dropout=dropout, bidirectional=False)
        self.norm = nn.LayerNorm(hidden)
        self.attn_pool = nn.Linear(hidden, 1)
        self.drop = nn.Dropout(dropout)
        self.fall_head = nn.Linear(hidden * 2, 1)
        self.type_head = nn.Linear(hidden * 2, 4)

    def forward(self, x):
        h = self.stem(x.transpose(1, 2)).transpose(1, 2)  # (B, 45, hidden)
        h, _ = self.gru(h)
        h = self.norm(h)
        w = torch.softmax(self.attn_pool(h), dim=1)
        attn_p = (h * w).sum(dim=1)
        max_p = h.amax(dim=1)
        feat = self.drop(torch.cat([attn_p, max_p], dim=-1))
        return self.fall_head(feat).squeeze(-1), self.type_head(feat)


def build_model(name: str, window_frames: int = 90):
    if name == "depthwise_mstcn":
        return DepthwiseMSTCN(window_frames=window_frames)
    if name == "tiny_transformer":
        return TinyTemporalTransformer(window_frames=window_frames)
    if name == "light_cnn_gru":
        return LightCNNGRU(window_frames=window_frames)
    raise ValueError(f"Unknown model: {name}")
