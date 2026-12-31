package app.elevenex.phone;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ComponentName;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.net.Uri;
import android.os.Process;
import android.provider.DocumentsContract;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient.FileChooserParams;
import android.widget.Toast;

import java.util.LinkedHashSet;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;

/** Only the system document picker may give a live, unlocked page temporary read access. */
final class AttachmentPicker {
    static final int LIMIT = 8;
    private static final Pattern MIME = Pattern.compile("[a-z0-9.+-]+/(?:[a-z0-9.+-]+|\\*)");
    private final Activity activity;
    private ValueCallback<Uri[]> callback;
    private boolean multiple;
    private int requestCode = 100;
    private Uri[] waiting;

    AttachmentPicker(Activity activity) {
        this.activity = activity;
    }

    boolean open(ValueCallback<Uri[]> result, FileChooserParams params) {
        int mode = params.getMode();
        if (callback != null || (mode != FileChooserParams.MODE_OPEN
                && mode != FileChooserParams.MODE_OPEN_MULTIPLE)) {
            result.onReceiveValue(null);
            return true;
        }
        multiple = mode == FileChooserParams.MODE_OPEN_MULTIPLE;
        Intent intent = documentRequest(params.getAcceptTypes(), multiple);
        ResolveInfo picker = activity.getPackageManager().resolveActivity(intent,
                PackageManager.MATCH_DEFAULT_ONLY | PackageManager.MATCH_SYSTEM_ONLY);
        if (picker == null || picker.activityInfo == null || !picker.activityInfo.exported) {
            result.onReceiveValue(null);
            Toast.makeText(activity, R.string.picker_unavailable, Toast.LENGTH_SHORT).show();
            return true;
        }
        intent.setComponent(new ComponentName(picker.activityInfo.packageName, picker.activityInfo.name));
        callback = result;
        requestCode = requestCode == 65534 ? 101 : requestCode + 1;
        try {
            activity.startActivityForResult(intent, requestCode);
        } catch (ActivityNotFoundException | SecurityException unavailable) {
            cancel();
            Toast.makeText(activity, R.string.picker_unavailable, Toast.LENGTH_SHORT).show();
        }
        return true;
    }

    static Intent documentRequest(String[] accept, boolean multiple) {
        Set<String> types = new LinkedHashSet<>();
        if (accept != null) {
            for (int i = 0; i < Math.min(accept.length, 16); i++) {
                String item = accept[i];
                if (item == null || item.length() > 256) continue;
                for (String type : item.toLowerCase(Locale.ROOT).split(",")) {
                    String mime = type.trim();
                    if (MIME.matcher(mime).matches() && types.size() < 16) types.add(mime);
                }
            }
        }
        Intent request = new Intent(Intent.ACTION_OPEN_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .setType(types.size() == 1 ? types.iterator().next() : "*/*")
                .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        if (types.size() > 1) request.putExtra(Intent.EXTRA_MIME_TYPES, types.toArray(new String[0]));
        return request;
    }

    void onResult(int code, int result, Intent data) {
        if (callback == null || code != requestCode) return;
        if (result != Activity.RESULT_OK || data == null) {
            cancel();
            return;
        }
        waiting = documents(data);
        if (waiting == null) {
            cancel();
            Toast.makeText(activity, activity.getString(R.string.invalid_files, LIMIT),
                    Toast.LENGTH_LONG).show();
        }
    }

    private Uri[] documents(Intent data) {
        ClipData clip = data.getClipData();
        int count = clip == null ? 1 : clip.getItemCount();
        if (count < 1 || count > (multiple ? LIMIT : 1)) return null;
        Set<Uri> uris = new LinkedHashSet<>();
        for (int i = 0; i < count; i++) {
            Uri uri = clip == null ? data.getData() : clip.getItemAt(i).getUri();
            if (uri == null || !"content".equals(uri.getScheme()) || uri.getAuthority() == null
                    || !DocumentsContract.isDocumentUri(activity, uri)
                    || activity.checkUriPermission(uri, Process.myPid(), Process.myUid(),
                    Intent.FLAG_GRANT_READ_URI_PERMISSION) != PackageManager.PERMISSION_GRANTED) {
                return null;
            }
            uris.add(uri);
        }
        return uris.toArray(new Uri[0]);
    }

    // Android can deliver the result before onResume or while device authentication is pending.
    void deliver() {
        if (waiting != null) complete(waiting);
    }

    void cancel() {
        complete(null);
    }

    private void complete(Uri[] files) {
        ValueCallback<Uri[]> result = callback;
        callback = null;
        waiting = null;
        if (result != null) result.onReceiveValue(files);
    }
}
