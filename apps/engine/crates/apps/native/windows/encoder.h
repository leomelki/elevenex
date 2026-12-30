// H.264 from the encoder that is part of Windows.
#pragma once
#include "platform.h"
#include <mfidl.h>
#include <mftransform.h>
#include <codecapi.h>
#include <strmif.h>

namespace host {
class Encoder {
    ComPtr<IMFTransform> transform_;
    ComPtr<ICodecAPI> settings_;
    ComPtr<IMFSample> out_;
    std::vector<BYTE> header_;
    int width_, height_;
    LONGLONG frames_ = 0;
public:
    static constexpr int AXIS = 2560, PIXELS = 4'096'000;
    /// Whether this Windows has one: some editions come without.
    static bool available();
    Encoder(int width, int height);
    /// `pixels` are rows of BGRA. The result is Annex B, with the parameter
    /// sets in front of every picture that can be shown without others.
    std::vector<BYTE> encode(const std::vector<BYTE>& pixels, bool whole, bool& key);
};
}
