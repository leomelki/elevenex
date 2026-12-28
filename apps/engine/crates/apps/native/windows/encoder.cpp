#include "encoder.h"
#include <algorithm>
#include <mfapi.h>
#include <mferror.h>
#include <wmcodecdsp.h>

namespace host {
/// Loaded when needed, because editions without media features lack the file.
struct Media {
    decltype(&::MFStartup) start = nullptr;
    decltype(&::MFCreateMediaType) type = nullptr;
    decltype(&::MFCreateSample) sample = nullptr;
    decltype(&::MFCreateMemoryBuffer) buffer = nullptr;
    bool ready = false;
    Media() {
        const HMODULE library = LoadLibraryExW(L"mfplat.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
        if (!library) return;
        const auto find = [&](auto& function, const char* name) {
            function = reinterpret_cast<std::remove_reference_t<decltype(function)>>(reinterpret_cast<void*>(GetProcAddress(library, name)));
            return function != nullptr;
        };
        ready = find(start, "MFStartup") && find(type, "MFCreateMediaType") && find(sample, "MFCreateSample")
            && find(buffer, "MFCreateMemoryBuffer") && SUCCEEDED(start(MF_VERSION, MFSTARTUP_LITE));
    }
};
static const Media& media() { static const Media one; return one; }

static constexpr const char* FAILED_TO_ENCODE = "Windows could not encode the picture.";

static ComPtr<IMFTransform> create() {
    ComPtr<IMFTransform> transform;
    if (media().ready) CoCreateInstance(CLSID_CMSH264EncoderMFT, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&transform));
    return transform;
}
bool Encoder::available() { return create() != nullptr; }

Encoder::Encoder(int width, int height) : transform_(create()), width_(width), height_(height) {
    require(transform_ != nullptr, "This edition of Windows has no H.264 encoder.");
    // Not every compiler's headers know the id of this interface.
    static constexpr GUID SETTINGS = {0x901db4c7, 0x31ce, 0x41a2, {0x85, 0xdc, 0x8f, 0xa0, 0xbf, 0x41, 0xb8, 0xda}};
    check(transform_->QueryInterface(SETTINGS, reinterpret_cast<void**>(settings_.ReleaseAndGetAddressOf())), FAILED_TO_ENCODE);
    const auto set = [&](const GUID& what, ULONG value) {
        VARIANT variant{};
        variant.vt = VT_UI4;
        variant.ulVal = value;
        return settings_->SetValue(&what, &variant);
    };
    const auto turn_on = [&](const GUID& what) {
        VARIANT variant{};
        variant.vt = VT_BOOL;
        variant.boolVal = VARIANT_TRUE;
        return settings_->SetValue(&what, &variant);
    };
    const auto describe = [&](const GUID& format) {
        ComPtr<IMFMediaType> type;
        check(media().type(&type), FAILED_TO_ENCODE);
        type->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
        type->SetGUID(MF_MT_SUBTYPE, format);
        type->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
        type->SetUINT64(MF_MT_FRAME_SIZE, UINT64(UINT32(width)) << 32 | UINT32(height));
        type->SetUINT64(MF_MT_FRAME_RATE, UINT64(30) << 32 | 1);
        type->SetUINT64(MF_MT_PIXEL_ASPECT_RATIO, UINT64(1) << 32 | 1);
        type->SetUINT32(MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709);
        type->SetUINT32(MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709);
        type->SetUINT32(MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709);
        type->SetUINT32(MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235);
        return type;
    };
    // Constant quality: text stays readable, and a window that does not change
    // costs nothing. Older versions ignore what they do not know.
    set(CODECAPI_AVEncCommonRateControlMode, eAVEncCommonRateControlMode_Quality);
    set(CODECAPI_AVEncCommonQuality, 72);
    set(CODECAPI_AVEncMPVDefaultBPictureCount, 0);
    turn_on(CODECAPI_AVLowLatencyMode);
    const auto output = describe(MFVideoFormat_H264);
    output->SetUINT32(MF_MT_AVG_BITRATE, 8'000'000);
    output->SetUINT32(MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_ConstrainedBase);
    if (FAILED(transform_->SetOutputType(0, output.Get(), 0))) {
        output->SetUINT32(MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_Base);
        check(transform_->SetOutputType(0, output.Get(), 0), FAILED_TO_ENCODE);
    }
    check(transform_->SetInputType(0, describe(MFVideoFormat_NV12).Get(), 0), FAILED_TO_ENCODE);
    // Whole pictures come when they are asked for.
    set(CODECAPI_AVEncMPVGOPSize, 100'000);
    check(transform_->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0), FAILED_TO_ENCODE);
    check(transform_->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0), FAILED_TO_ENCODE);
    ComPtr<IMFMediaType> agreed;
    UINT32 bytes = 0;
    if (SUCCEEDED(transform_->GetOutputCurrentType(0, &agreed)) && SUCCEEDED(agreed->GetBlobSize(MF_MT_MPEG_SEQUENCE_HEADER, &bytes))) {
        header_.resize(bytes);
        agreed->GetBlob(MF_MT_MPEG_SEQUENCE_HEADER, header_.data(), bytes, &bytes);
    }
    MFT_OUTPUT_STREAM_INFO info{};
    check(transform_->GetOutputStreamInfo(0, &info), FAILED_TO_ENCODE);
    ComPtr<IMFMediaBuffer> buffer;
    check(media().buffer(std::max(info.cbSize, DWORD(width * height * 2)), &buffer), FAILED_TO_ENCODE);
    check(media().sample(&out_), FAILED_TO_ENCODE);
    check(out_->AddBuffer(buffer.Get()), FAILED_TO_ENCODE);
}

/// BT.709 with the limited range, two rows at a time.
static void convert(const BYTE* pixels, BYTE* luma, int width, int height) {
    BYTE* chroma = luma + size_t(width) * size_t(height);
    const size_t row = size_t(width) * 4;
    for (int y = 0; y < height; ++y) {
        const BYTE* from = pixels + size_t(y) * row;
        BYTE* to = luma + size_t(y) * size_t(width);
        for (int x = 0; x < width; ++x)
            to[x] = BYTE((16 * 65536 + 32768 + 4064 * from[x * 4] + 40254 * from[x * 4 + 1] + 11966 * from[x * 4 + 2]) >> 16);
    }
    for (int y = 0; y < height; y += 2) {
        const BYTE *a = pixels + size_t(y) * row, *b = a + row;
        BYTE* to = chroma + size_t(y / 2) * size_t(width);
        for (int x = 0; x < width; x += 2) {
            const int at = x * 4;
            const int blue = a[at] + a[at + 4] + b[at] + b[at + 4];
            const int green = a[at + 1] + a[at + 5] + b[at + 1] + b[at + 5];
            const int red = a[at + 2] + a[at + 6] + b[at + 2] + b[at + 6];
            to[x] = BYTE((128 * 262144 + 131072 + 28784 * blue - 22189 * green - 6595 * red) >> 18);
            to[x + 1] = BYTE((128 * 262144 + 131072 - 2639 * blue - 26145 * green + 28784 * red) >> 18);
        }
    }
}

/// What kinds of parts it has, as bits by their type.
static uint32_t kinds(const std::vector<BYTE>& bytes) {
    uint32_t found = 0;
    for (size_t i = 0; i + 3 < bytes.size(); ++i)
        if (!bytes[i] && !bytes[i + 1] && bytes[i + 2] == 1) { found |= 1u << (bytes[i + 3] & 31); i += 3; }
    return found;
}

std::vector<BYTE> Encoder::encode(const std::vector<BYTE>& pixels, bool whole, bool& key) {
    if (whole) {
        VARIANT variant{};
        variant.vt = VT_UI4;
        variant.ulVal = 1;
        check(settings_->SetValue(&CODECAPI_AVEncVideoForceKeyFrame, &variant), FAILED_TO_ENCODE);
    }
    const DWORD size = DWORD(width_ * height_ * 3 / 2);
    ComPtr<IMFMediaBuffer> buffer;
    ComPtr<IMFSample> sample;
    BYTE* memory = nullptr;
    check(media().buffer(size, &buffer), FAILED_TO_ENCODE);
    check(buffer->Lock(&memory, nullptr, nullptr), FAILED_TO_ENCODE);
    convert(pixels.data(), memory, width_, height_);
    buffer->Unlock();
    buffer->SetCurrentLength(size);
    check(media().sample(&sample), FAILED_TO_ENCODE);
    check(sample->AddBuffer(buffer.Get()), FAILED_TO_ENCODE);
    // Even steps: the encoder judges by them, and pictures come when they come.
    constexpr LONGLONG STEP = 10'000'000 / 30;
    sample->SetSampleTime(frames_++ * STEP);
    sample->SetSampleDuration(STEP);
    check(transform_->ProcessInput(0, sample.Get(), 0), FAILED_TO_ENCODE);

    std::vector<BYTE> bytes;
    for (;;) {
        ComPtr<IMFMediaBuffer> made;
        check(out_->GetBufferByIndex(0, &made), FAILED_TO_ENCODE);
        made->SetCurrentLength(0);
        MFT_OUTPUT_DATA_BUFFER output{0, out_.Get(), 0, nullptr};
        DWORD status = 0;
        const auto result = transform_->ProcessOutput(0, 1, &output, &status);
        if (output.pEvents) output.pEvents->Release();
        if (result == MF_E_TRANSFORM_NEED_MORE_INPUT) break;
        check(result, FAILED_TO_ENCODE);
        DWORD length = 0;
        check(made->Lock(&memory, nullptr, &length), FAILED_TO_ENCODE);
        bytes.insert(bytes.end(), memory, memory + length);
        made->Unlock();
    }
    const auto found = kinds(bytes);
    key = (found & 1u << 5) != 0;
    if (key && !(found & 1u << 7)) bytes.insert(bytes.begin(), header_.begin(), header_.end());
    return bytes;
}
}
